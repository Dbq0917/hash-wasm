const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
	crc64FileSequential,
	openCRC64FileHasher,
} = require("../dist/index.umd.js");

function parseArgs(argv) {
	const options = {
		file: null,
		sizeMb: 256,
		workers: 4,
		chunkMb: 8,
		ioChunkMb: 4,
		rounds: 3,
		expected: null,
		keep: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
			i += 1;
			return argv[i];
		};
		switch (arg) {
			case "--file":
				options.file = next();
				break;
			case "--size-mb":
				options.sizeMb = Number(next());
				break;
			case "--workers":
				options.workers = Number(next());
				break;
			case "--chunk-mb":
				options.chunkMb = Number(next());
				break;
			case "--io-chunk-mb":
				options.ioChunkMb = Number(next());
				break;
			case "--rounds":
				options.rounds = Number(next());
				break;
			case "--expected":
				options.expected = next().toLowerCase();
				break;
			case "--keep":
				options.keep = true;
				break;
			case "--help":
			case "-h":
				console.log(
					"usage: node bench/bench-crc64.js [--file PATH] [--size-mb 256] [--workers 4] [--chunk-mb 8] [--rounds 3] [--expected CRC64] [--keep]",
				);
				process.exit(0);
				break;
			default:
				throw new Error(`Unknown argument: ${arg}`);
		}
	}

	if (!Number.isFinite(options.sizeMb) || options.sizeMb <= 0) {
		throw new Error("--size-mb must be positive");
	}
	if (!Number.isInteger(options.workers) || options.workers < 1) {
		throw new Error("--workers must be a positive integer");
	}
	if (!Number.isFinite(options.chunkMb) || options.chunkMb <= 0) {
		throw new Error("--chunk-mb must be positive");
	}
	if (!Number.isInteger(options.rounds) || options.rounds < 1) {
		throw new Error("--rounds must be a positive integer");
	}
	if (options.expected !== null && !/^[0-9a-f]{16}$/.test(options.expected)) {
		throw new Error("--expected must be exactly 16 hex characters");
	}
	return options;
}

function makeFixture(file, sizeBytes) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const fd = fs.openSync(file, "w");
	const blockSize = 4 * 1024 * 1024;
	const block = Buffer.allocUnsafe(Math.min(blockSize, sizeBytes));
	let state = 0x9e3779b9;
	let remaining = sizeBytes;
	try {
		while (remaining > 0) {
			const size = Math.min(block.length, remaining);
			for (let i = 0; i < size; i++) {
				state ^= state << 13;
				state >>>= 0;
				state ^= state >>> 17;
				state ^= state << 5;
				state >>>= 0;
				block[i] = state & 0xff;
			}
			fs.writeSync(fd, block, 0, size);
			remaining -= size;
		}
	} finally {
		fs.closeSync(fd);
	}
}

function elapsedMs(start) {
	return Number(process.hrtime.bigint() - start) / 1e6;
}

function startRssSampler() {
	let peak = process.memoryUsage().rss;
	const timer = setInterval(() => {
		peak = Math.max(peak, process.memoryUsage().rss);
	}, 5);
	timer.unref();
	return {
		stop() {
			clearInterval(timer);
			peak = Math.max(peak, process.memoryUsage().rss);
			return peak;
		},
	};
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	let file = options.file;
	let generated = false;

	if (file === null) {
		file = path.join(
			os.tmpdir(),
			`hash-wasm-crc64-${process.pid}-${options.sizeMb}MiB.bin`,
		);
		const size = Math.round(options.sizeMb * 1024 * 1024);
		console.log(`generating ${size} byte fixture at ${file}`);
		makeFixture(file, size);
		generated = true;
	}

	const stat = fs.statSync(file);
	const chunkSize = Math.round(options.chunkMb * 1024 * 1024);
	const ioChunkSize = Math.round(options.ioChunkMb * 1024 * 1024);

	const sampler = startRssSampler();
	let sequentialMs;
	let parallelMs;
	let sequential;
	let parallel;
	let hasher = null;
	try {
		let start = process.hrtime.bigint();
		sequential = await crc64FileSequential(file, { ioChunkSize });
		sequentialMs = elapsedMs(start);

		hasher = await openCRC64FileHasher({
			workers: options.workers,
			chunkSize,
			ioChunkSize,
		});

		// Warm the persistent workers and their WASM instances before timing.
		await hasher.hashFile(file);
		const rounds = [];
		for (let i = 0; i < options.rounds; i++) {
			start = process.hrtime.bigint();
			parallel = await hasher.hashFile(file);
			rounds.push(elapsedMs(start));
			if (parallel !== sequential) {
				throw new Error(
					`CRC-64 reconciliation mismatch: sequential=${sequential} parallel=${parallel}; refusing chained value`,
				);
			}
		}
		parallelMs = Math.min(...rounds);

		if (options.expected !== null && sequential !== options.expected) {
			throw new Error(
				`Full-file CRC-64 mismatch: expected=${options.expected} got=${sequential}`,
			);
		}

		const peakRss = Math.max(
			sampler.stop(),
			process.resourceUsage().maxRSS * 1024,
		);
		console.log(
			JSON.stringify(
				{
					file,
					fileBytes: stat.size,
					workers: options.workers,
					chunkBytes: chunkSize,
					sequentialMs: Number(sequentialMs.toFixed(1)),
					parallelMs: Number(parallelMs.toFixed(1)),
					parallelRoundsMs: rounds.map((value) => Number(value.toFixed(1))),
					peakRssMB: Number((peakRss / 1048576).toFixed(1)),
					sequential,
					parallel,
					matchesSequential: sequential === parallel,
					matchesExpected:
						options.expected === null ? null : sequential === options.expected,
				},
				null,
				2,
			),
		);
	} finally {
		sampler.stop();
		if (hasher !== null) {
			await hasher.close();
		}
		if (generated && !options.keep) {
			fs.rmSync(file, { force: true });
		}
	}
}

main().catch((error) => {
	console.error(error.stack || String(error));
	process.exit(1);
});
