import wasmJson from "../wasm/crc64.wasm.json";
import { createCRC64 } from "./crc64";
import {
	type CRC64Part,
	CRC64_DEFAULT_POLYNOMIAL,
	crc64CombineParts,
} from "./crc64-combine";

export type CRC64FileOptions = {
	/**
	 * Number of persistent workers. Defaults to 4. Use 1 to stay on the
	 * single-threaded reference path.
	 */
	workers?: number;
	/**
	 * Size of each independently hashed file region. Defaults to 8 MiB.
	 */
	chunkSize?: number;
	/**
	 * Read buffer used inside each worker. Defaults to 4 MiB.
	 */
	ioChunkSize?: number;
	polynomial?: string;
	/**
	 * If worker threads are unavailable or fail to start, hash the file on the
	 * calling thread instead of rejecting. Defaults to true.
	 */
	fallbackToSequential?: boolean;
};

export type CRC64FileHasher = {
	hashFile: (path: string) => Promise<string>;
	close: () => Promise<void>;
};

type FileTask = {
	index: number;
	start: number;
	length: number;
};

type TaskResult = {
	crc: string;
	length: number;
};

type WorkerReply =
	| { type: "ready" }
	| { type: "result"; id: number; crc: string; length: number }
	| { type: "error"; id: number; error: string };

const DEFAULT_WORKERS = 4;
const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024;
const DEFAULT_IO_CHUNK_SIZE = 4 * 1024 * 1024;

const WORKER_SOURCE = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");

const wasmBytes = Buffer.from(workerData.wasmBase64, "base64");
const polynomial = BigInt("0x" + workerData.polynomial);
const polyLo = Number(polynomial & 0xffffffffn);
const polyHi = Number((polynomial >> 32n) & 0xffffffffn);
const ioChunkSize = workerData.ioChunkSize;

let exportsRef;
let memoryView;
let bufferOffset;
let buffer;

function initialize() {
  return WebAssembly.instantiate(wasmBytes, {}).then(({ instance }) => {
    exportsRef = instance.exports;
    bufferOffset = exportsRef.Hash_GetBuffer();
    memoryView = new Uint8Array(exportsRef.memory.buffer);
    buffer = Buffer.allocUnsafe(ioChunkSize);
    parentPort.postMessage({ type: "ready" });
  });
}

function hashRange(file, start, length) {
  const view = new DataView(exportsRef.memory.buffer);
  view.setUint32(bufferOffset, polyLo, true);
  view.setUint32(bufferOffset + 4, polyHi, true);
  exportsRef.Hash_Init();

  const fd = fs.openSync(file, "r");
  try {
    let position = start;
    let remaining = length;
    while (remaining > 0) {
      const take = Math.min(buffer.length, remaining);
      const read = fs.readSync(fd, buffer, 0, take, position);
      if (read <= 0) {
        throw new Error("Unexpected end of file at byte " + position);
      }
      let offset = 0;
      while (offset < read) {
        const updateLength = Math.min(16384, read - offset);
        memoryView.set(
          buffer.subarray(offset, offset + updateLength),
          bufferOffset
        );
        exportsRef.Hash_Update(updateLength);
        offset += updateLength;
      }
      position += read;
      remaining -= read;
    }
  } finally {
    fs.closeSync(fd);
  }

  exportsRef.Hash_Final();
  return Buffer.from(memoryView.buffer, bufferOffset, 8).toString("hex");
}

let queue = Promise.resolve();
parentPort.on("message", (message) => {
  if (message.type === "shutdown") {
    queue = queue.then(() => process.exit(0));
    return;
  }
  queue = queue.then(() => {
    try {
      const crc = hashRange(message.file, message.start, message.length);
      parentPort.postMessage({
        type: "result",
        id: message.id,
        crc,
        length: message.length,
      });
    } catch (error) {
      parentPort.postMessage({
        type: "error",
        id: message.id,
        error: error && error.stack ? error.stack : String(error),
      });
    }
  });
});

initialize().catch((error) => {
  parentPort.postMessage({
    type: "error",
    id: -1,
    error: error && error.stack ? error.stack : String(error),
  });
});
`;

function validateOptions(options: CRC64FileOptions): void {
	const workers = options.workers ?? DEFAULT_WORKERS;
	const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
	const ioChunkSize = options.ioChunkSize ?? DEFAULT_IO_CHUNK_SIZE;

	if (!Number.isInteger(workers) || workers < 1) {
		throw new Error("workers must be a positive integer");
	}
	if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
		throw new Error("chunkSize must be a positive safe integer");
	}
	if (!Number.isSafeInteger(ioChunkSize) || ioChunkSize < 1) {
		throw new Error("ioChunkSize must be a positive safe integer");
	}
}

class WorkerHandle {
	private readonly worker: import("node:worker_threads").Worker;
	private ready: Promise<void>;
	private resolveReady: () => void;
	private rejectReady: (error: Error) => void;
	private nextId = 0;
	private pending = new Map<
		number,
		{ resolve: (value: TaskResult) => void; reject: (error: Error) => void }
	>();

	constructor(worker: import("node:worker_threads").Worker) {
		this.worker = worker;
		this.ready = new Promise((resolve, reject) => {
			this.resolveReady = resolve;
			this.rejectReady = reject;
		});

		this.worker.on("message", (reply: WorkerReply) => {
			if (reply.type === "ready") {
				this.resolveReady();
				return;
			}

			const pending = this.pending.get(reply.id);
			if (reply.type === "error" && reply.id === -1) {
				this.rejectReady(new Error(reply.error));
				return;
			}
			if (pending === undefined) {
				return;
			}
			this.pending.delete(reply.id);
			if (reply.type === "error") {
				pending.reject(new Error(reply.error));
			} else {
				pending.resolve({ crc: reply.crc, length: reply.length });
			}
		});

		this.worker.on("error", (error) => {
			this.rejectReady(error);
			for (const pending of this.pending.values()) {
				pending.reject(error);
			}
			this.pending.clear();
		});

		this.worker.on("exit", (code) => {
			if (code !== 0) {
				const error = new Error(`CRC-64 worker exited with code ${code}`);
				this.rejectReady(error);
				for (const pending of this.pending.values()) {
					pending.reject(error);
				}
				this.pending.clear();
			}
		});
	}

	async waitUntilReady(): Promise<void> {
		await this.ready;
	}

	run(file: string, task: FileTask): Promise<TaskResult> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.worker.postMessage({
				type: "hash",
				id,
				file,
				start: task.start,
				length: task.length,
			});
		});
	}

	async close(): Promise<void> {
		try {
			this.worker.postMessage({ type: "shutdown" });
		} catch {
			// The worker may already be gone.
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				this.worker.terminate().finally(resolve);
			}, 1000);
			this.worker.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
}

export async function crc64FileSequential(
	path: string,
	options: Pick<CRC64FileOptions, "ioChunkSize" | "polynomial"> = {},
): Promise<string> {
	const ioChunkSize = options.ioChunkSize ?? DEFAULT_IO_CHUNK_SIZE;
	const polynomial = options.polynomial ?? CRC64_DEFAULT_POLYNOMIAL;
	if (!Number.isSafeInteger(ioChunkSize) || ioChunkSize < 1) {
		throw new Error("ioChunkSize must be a positive safe integer");
	}

	// @ts-ignore dynamic import keeps Node-only modules out of browser bundles
	const fs = await import("node:fs/promises");
	const handle = await fs.open(path, "r");
	const hasher = await createCRC64(polynomial);
	const buffer = Buffer.allocUnsafe(ioChunkSize);

	try {
		let position = 0;
		while (true) {
			const { bytesRead } = await handle.read(
				buffer,
				0,
				buffer.length,
				position,
			);
			if (bytesRead === 0) {
				break;
			}
			hasher.update(
				new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead),
			);
			position += bytesRead;
		}
	} finally {
		await handle.close();
	}

	return hasher.digest();
}

export async function openCRC64FileHasher(
	options: CRC64FileOptions = {},
): Promise<CRC64FileHasher> {
	validateOptions(options);
	const workerCount = options.workers ?? DEFAULT_WORKERS;
	const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
	const ioChunkSize = options.ioChunkSize ?? DEFAULT_IO_CHUNK_SIZE;
	const polynomial = options.polynomial ?? CRC64_DEFAULT_POLYNOMIAL;

	// @ts-ignore dynamic import keeps Node-only modules out of browser bundles
	const { Worker } = await import("node:worker_threads");
	const workers: WorkerHandle[] = [];

	try {
		for (let i = 0; i < workerCount; i++) {
			const worker = new Worker(WORKER_SOURCE, {
				eval: true,
				workerData: {
					wasmBase64: wasmJson.data,
					polynomial,
					ioChunkSize,
				},
			});
			workers.push(new WorkerHandle(worker));
		}
		await Promise.all(workers.map((worker) => worker.waitUntilReady()));
	} catch (error) {
		await Promise.all(workers.map((worker) => worker.close()));
		throw error;
	}

	const hashFile = async (path: string): Promise<string> => {
		// @ts-ignore dynamic import keeps Node-only modules out of browser bundles
		const fs = await import("node:fs/promises");
		const stat = await fs.stat(path);
		if (!stat.isFile()) {
			throw new Error(`Not a regular file: ${path}`);
		}
		if (stat.size === 0) {
			return crc64CombineParts([], polynomial);
		}

		const tasks: FileTask[] = [];
		for (let start = 0, index = 0; start < stat.size; start += chunkSize) {
			tasks.push({
				index,
				start,
				length: Math.min(chunkSize, stat.size - start),
			});
			index += 1;
		}

		const results: TaskResult[] = new Array(tasks.length);
		const lanes: FileTask[][] = Array.from(
			{ length: Math.min(workers.length, tasks.length) },
			() => [],
		);
		for (const task of tasks) {
			lanes[task.index % lanes.length].push(task);
		}

		await Promise.all(
			lanes.map(async (lane, laneIndex) => {
				const worker = workers[laneIndex];
				for (const task of lane) {
					results[task.index] = await worker.run(path, task);
				}
			}),
		);

		const parts: CRC64Part[] = results.map((result) => ({
			crc: result.crc,
			length: result.length,
		}));
		return crc64CombineParts(parts, polynomial);
	};

	return {
		hashFile,
		close: async () => {
			await Promise.all(workers.map((worker) => worker.close()));
		},
	};
}

/**
 * Hashes a file and returns the CRC-64 of the complete byte stream.
 *
 * With `workers > 1` the file is split into independent regions, each region
 * is hashed by a persistent worker, and the region CRCs are reconciled in file
 * order. The result is byte-for-byte identical to one sequential pass over the
 * whole file.
 */
export async function crc64File(
	path: string,
	options: CRC64FileOptions = {},
): Promise<string> {
	validateOptions(options);
	const workers = options.workers ?? DEFAULT_WORKERS;
	const fallbackToSequential = options.fallbackToSequential ?? true;

	if (workers === 1) {
		return crc64FileSequential(path, options);
	}

	let hasher: CRC64FileHasher | null = null;
	try {
		hasher = await openCRC64FileHasher(options);
		return await hasher.hashFile(path);
	} catch (error) {
		if (!fallbackToSequential) {
			throw error;
		}
		return crc64FileSequential(path, options);
	} finally {
		if (hasher !== null) {
			await hasher.close();
		}
	}
}
