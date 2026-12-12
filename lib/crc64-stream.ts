import { createCRC64 } from "./crc64";
import {
	type CRC64Part,
	CRC64_DEFAULT_POLYNOMIAL,
	crc64CombineParts,
} from "./crc64-combine";
import type { IDataType } from "./util";

export type CRC64ChunkSource = Iterable<IDataType> | AsyncIterable<IDataType>;

/**
 * Computes CRC-64 over an iterable of chunks without concatenating them first.
 * This is the single-threaded reference path: it is intentionally simple and
 * streams at the caller's pace.
 */
export async function crc64Stream(
	chunks: CRC64ChunkSource,
	polynomial: string = CRC64_DEFAULT_POLYNOMIAL,
): Promise<string> {
	const hasher = await createCRC64(polynomial);
	for await (const chunk of chunks) {
		hasher.update(chunk);
	}
	return hasher.digest();
}

/**
 * Computes CRC-64 from already-hashed chunks. The chunks must be supplied in
 * message order and their lengths must cover the original message exactly.
 */
export function crc64FromParts(
	parts: readonly CRC64Part[],
	polynomial: string = CRC64_DEFAULT_POLYNOMIAL,
): string {
	return crc64CombineParts(parts, polynomial);
}
