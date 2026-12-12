export const CRC64_DEFAULT_POLYNOMIAL = "c96c5795d7870f42";

/**
 * A chunk of a larger message. `crc` is the hexadecimal CRC-64 of the chunk
 * and `length` is the number of bytes in that chunk.
 */
export type CRC64Part = {
	crc: string | Uint8Array;
	length: number;
};

type U64 = { hi: number; lo: number };
type ShiftOperator = U64[];

const operatorCache = new Map<string, ShiftOperator[]>();

function xor64(left: U64, right: U64): U64 {
	return { hi: (left.hi ^ right.hi) >>> 0, lo: (left.lo ^ right.lo) >>> 0 };
}

function shiftLeftOne(value: U64): U64 {
	return {
		hi: ((value.hi << 1) | (value.lo >>> 31)) >>> 0,
		lo: (value.lo << 1) >>> 0,
	};
}

function parsePolynomial(polynomial: string): U64 {
	if (typeof polynomial !== "string" || !/^[0-9a-fA-F]{16}$/.test(polynomial)) {
		throw new Error("Polynomial must be provided as a 16 char long hex string");
	}
	return {
		hi: Number.parseInt(polynomial.slice(0, 8), 16) >>> 0,
		lo: Number.parseInt(polynomial.slice(8), 16) >>> 0,
	};
}

function parseCRC64(value: string | Uint8Array): U64 {
	if (value instanceof Uint8Array) {
		if (value.length !== 8) {
			throw new Error("CRC-64 binary value must be exactly 8 bytes");
		}
		return {
			hi:
				((value[0] << 24) | (value[1] << 16) | (value[2] << 8) | value[3]) >>>
				0,
			lo:
				((value[4] << 24) | (value[5] << 16) | (value[6] << 8) | value[7]) >>>
				0,
		};
	}

	if (typeof value !== "string" || !/^[0-9a-fA-F]{16}$/.test(value)) {
		throw new Error("CRC-64 value must be a 16 char long hex string");
	}
	return {
		hi: Number.parseInt(value.slice(0, 8), 16) >>> 0,
		lo: Number.parseInt(value.slice(8), 16) >>> 0,
	};
}

function formatCRC64(crc: U64): string {
	return `${crc.hi.toString(16).padStart(8, "0")}${crc.lo
		.toString(16)
		.padStart(8, "0")}`;
}

function matrixTimes(matrix: ShiftOperator, vector: U64): U64 {
	let hi = 0;
	let lo = 0;
	for (let bit = 0; bit < 64; bit++) {
		const word = bit < 32 ? vector.lo : vector.hi;
		if (((word >>> (bit & 31)) & 1) !== 0) {
			hi ^= matrix[bit].hi;
			lo ^= matrix[bit].lo;
		}
	}
	return { hi: hi >>> 0, lo: lo >>> 0 };
}

function squareMatrix(out: ShiftOperator, matrix: ShiftOperator): void {
	for (let bit = 0; bit < 64; bit++) {
		out[bit] = matrixTimes(matrix, matrix[bit]);
	}
}

function getShiftOperators(polynomial: string): ShiftOperator[] {
	const cached = operatorCache.get(polynomial);
	if (cached !== undefined) {
		return cached;
	}

	// The matrix convention is the same as zlib's crc32_combine(): applying a
	// matrix to a CRC value appends zero bytes to the message. The first
	// square turns one zero bit into one zero byte, so the operators represent
	// 1, 2, 4, ... bytes.
	const operators: ShiftOperator[] = new Array(53);
	const oneBit: ShiftOperator = new Array(64);
	const twoBits: ShiftOperator = new Array(64);
	const fourBits: ShiftOperator = new Array(64);
	const scratch: ShiftOperator = new Array(64);

	oneBit[0] = parsePolynomial(polynomial);
	let row: U64 = { hi: 0, lo: 1 };
	for (let bit = 1; bit < 64; bit++) {
		oneBit[bit] = row;
		row = shiftLeftOne(row);
	}

	squareMatrix(twoBits, oneBit);
	squareMatrix(fourBits, twoBits);

	let source = fourBits;
	let target = scratch;
	for (let bit = 0; bit < operators.length; bit++) {
		squareMatrix(target, source);
		operators[bit] = target.slice();
		source = target;
		target = target === scratch ? new Array(64) : scratch;
	}

	operatorCache.set(polynomial, operators);
	return operators;
}

function shiftCRC64(crc: U64, length: number, polynomial: string): U64 {
	if (!Number.isSafeInteger(length) || length < 0) {
		throw new Error("Chunk length must be a non-negative safe integer");
	}
	if (length === 0) {
		return crc;
	}

	const operators = getShiftOperators(polynomial);
	let value = crc;
	let remaining = length;
	let bit = 0;
	while (remaining > 0) {
		if (remaining % 2 === 1) {
			value = matrixTimes(operators[bit], value);
		}
		remaining = Math.floor(remaining / 2);
		bit += 1;
	}
	return value;
}

/**
 * Combines two CRC-64 values where `right` describes the bytes that follow the
 * data described by `left`. `rightLength` is the byte length of the right side.
 *
 * This is the standard CRC concatenation identity:
 * crc(A || B) = shift(crc(A), len(B)) XOR crc(B)
 */
export function crc64Combine(
	left: string | Uint8Array,
	right: string | Uint8Array,
	rightLength: number,
	polynomial: string = CRC64_DEFAULT_POLYNOMIAL,
): string {
	parsePolynomial(polynomial);
	const leftCRC = parseCRC64(left);
	const rightCRC = parseCRC64(right);
	const shifted = shiftCRC64(leftCRC, rightLength, polynomial);
	return formatCRC64(xor64(shifted, rightCRC));
}

/**
 * Combines chunks in message order. An empty list represents the empty message
 * and returns the CRC-64 of zero bytes.
 */
export function crc64CombineParts(
	parts: readonly CRC64Part[],
	polynomial: string = CRC64_DEFAULT_POLYNOMIAL,
): string {
	parsePolynomial(polynomial);
	let crc: U64 = { hi: 0, lo: 0 };
	for (const part of parts) {
		const partCRC = parseCRC64(part.crc);
		crc = xor64(shiftCRC64(crc, part.length, polynomial), partCRC);
	}
	return formatCRC64(crc);
}

/**
 * Incremental, order-sensitive CRC-64 reconciler. It accepts component CRCs
 * (for example one value per worker) without needing the original bytes.
 */
export class CRC64Reconciler {
	private readonly polynomial: string;
	private crc: U64 = { hi: 0, lo: 0 };
	private parts = 0;

	constructor(polynomial: string = CRC64_DEFAULT_POLYNOMIAL) {
		parsePolynomial(polynomial);
		this.polynomial = polynomial;
	}

	append(crc: string | Uint8Array, length: number): this {
		const partCRC = parseCRC64(crc);
		this.crc = xor64(shiftCRC64(this.crc, length, this.polynomial), partCRC);
		this.parts += 1;
		return this;
	}

	get length(): number {
		return this.parts;
	}

	digest(): string {
		return formatCRC64(this.crc);
	}
}

/**
 * Convenience wrapper for callers that already have message chunks but want
 * the reconciliation path exercised explicitly.
 */
export function crc64Reconcile(
	parts: readonly CRC64Part[],
	polynomial: string = CRC64_DEFAULT_POLYNOMIAL,
): string {
	return crc64CombineParts(parts, polynomial);
}
