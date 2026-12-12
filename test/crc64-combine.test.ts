import {
	CRC64Reconciler,
	crc64,
	crc64Combine,
	crc64CombineParts,
	crc64FromParts,
	crc64Stream,
} from "../lib";
/* global test, expect */

function makeData(size: number, seed: number): Uint8Array {
	const data = new Uint8Array(size);
	let state = seed >>> 0;
	for (let i = 0; i < size; i++) {
		state ^= state << 13;
		state >>>= 0;
		state ^= state >>> 17;
		state ^= state << 5;
		state >>>= 0;
		data[i] = state & 0xff;
	}
	return data;
}

test("combines two CRC-64 values", async () => {
	const data = makeData(4097, 7);
	const split = 1234;
	const left = data.subarray(0, split);
	const right = data.subarray(split);

	const combined = crc64Combine(
		await crc64(left),
		await crc64(right),
		right.length,
	);
	expect(combined).toBe(await crc64(data));
});

test("reconciles arbitrary chunk boundaries", async () => {
	const data = makeData(65537, 17);
	const sizes = [0, 1, 2, 3, 7, 8, 31, 32, 63, 1024, 4096, 17, 8193];
	let offset = 0;
	const parts = [];
	let index = 0;
	while (offset < data.length) {
		const size = Math.min(sizes[index % sizes.length], data.length - offset);
		const chunk = data.subarray(offset, offset + size);
		parts.push({ crc: await crc64(chunk), length: chunk.length });
		offset += size;
		index += 1;
	}

	expect(crc64CombineParts(parts)).toBe(await crc64(data));
	expect(crc64FromParts(parts)).toBe(await crc64(data));

	const reconciler = new CRC64Reconciler();
	for (const part of parts) {
		reconciler.append(part.crc, part.length);
	}
	expect(reconciler.length).toBe(parts.length);
	expect(reconciler.digest()).toBe(await crc64(data));
});

test("empty part list is the empty message", () => {
	expect(crc64CombineParts([])).toBe("0000000000000000");
});

test("streams chunks without concatenating", async () => {
	const data = makeData(8193, 55);
	const chunks = [
		data.subarray(0, 1),
		data.subarray(1, 1024),
		data.subarray(1024, 4097),
		data.subarray(4097),
	];
	expect(await crc64Stream(chunks)).toBe(await crc64(data));
});

test("accepts binary CRC values", async () => {
	const data = makeData(1000, 99);
	const split = 333;
	const polynomial = "d800000000000000";
	const left = Buffer.from(
		await crc64(data.subarray(0, split), polynomial),
		"hex",
	);
	const right = Buffer.from(
		await crc64(data.subarray(split), polynomial),
		"hex",
	);

	expect(crc64Combine(left, right, data.length - split, polynomial)).toBe(
		await crc64(data, polynomial),
	);
});

test("supports a custom polynomial", async () => {
	const data = makeData(4000, 123);
	const polynomial = "d800000000000000";
	const split = 1777;
	const left = data.subarray(0, split);
	const right = data.subarray(split);

	expect(
		crc64Combine(
			await crc64(left, polynomial),
			await crc64(right, polynomial),
			right.length,
			polynomial,
		),
	).toBe(await crc64(data, polynomial));
});

test("rejects malformed inputs", async () => {
	expect(() => crc64Combine("0", "0", 1)).toThrow();
	expect(() =>
		crc64Combine("0000000000000000", "0000000000000000", -1),
	).toThrow();
	expect(() => crc64CombineParts([{ crc: "not-a-crc", length: 1 }])).toThrow();
	await expect(crc64("a", "1234")).rejects.toThrow();
});
