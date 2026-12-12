import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc64, crc64File, createCRC64, openCRC64FileHasher } from "../lib";
/* global test, expect, afterAll */

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hash-wasm-crc64-"));

afterAll(() => {
	fs.rmSync(directory, { recursive: true, force: true });
});

function writeFixture(name: string, size: number, seed: number): string {
	const data = Buffer.allocUnsafe(size);
	let state = seed >>> 0;
	for (let i = 0; i < size; i++) {
		state ^= state << 13;
		state >>>= 0;
		state ^= state >>> 17;
		state ^= state << 5;
		state >>>= 0;
		data[i] = state & 0xff;
	}
	const file = path.join(directory, name);
	fs.writeFileSync(file, data);
	return file;
}

test("parallel file hashing matches one full pass", async () => {
	const file = writeFixture("parallel.bin", 5 * 1024 * 1024 + 123, 42);
	const expected = await crc64(fs.readFileSync(file));
	const hasher = await openCRC64FileHasher({
		workers: 4,
		chunkSize: 384 * 1024,
		ioChunkSize: 64 * 1024,
	});
	try {
		expect(await hasher.hashFile(file)).toBe(expected);
		expect(await hasher.hashFile(file)).toBe(expected);
	} finally {
		await hasher.close();
	}
});

test("one-shot API can fall back to a single thread", async () => {
	const file = writeFixture("single.bin", 1024 * 1024 + 7, 43);
	const expected = await crc64(fs.readFileSync(file));
	expect(await crc64File(file, { workers: 1 })).toBe(expected);
	expect(
		await crc64File(file, {
			workers: 4,
			chunkSize: 128 * 1024,
			fallbackToSequential: true,
		}),
	).toBe(expected);
});

test("empty file", async () => {
	const file = writeFixture("empty.bin", 0, 1);
	expect(await crc64File(file, { workers: 4 })).toBe("0000000000000000");
});

test("hasher can be fed again after digest without init", async () => {
	const hasher = await createCRC64();
	hasher.update("abc");
	expect(hasher.digest()).toBe("2cd8094a1a277627");
	hasher.update("abc");
	expect(hasher.digest()).toBe("2cd8094a1a277627");

	const iso = await createCRC64("d800000000000000");
	iso.update("abc");
	expect(iso.digest()).toBe("3776c42000000000");
	iso.update("abc");
	expect(iso.digest()).toBe("3776c42000000000");
});
