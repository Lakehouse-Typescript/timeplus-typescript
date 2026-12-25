/** How many runs of characters two texts have in common: `ngram_distance` and `ngram_search`. */
import { ColumnConst, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { crc32cWords } from "../../common/hash/index.ts";
import { promisedLength } from "../../common/utf8.ts";
import { types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type FunctionDefinition, illegalType } from "../function.ts";
import { type Texts, textsOf } from "./texts.ts";

/** Longer texts are taken to be different. */
const maxSize = 32768;

/** Writes the hashes of all runs of characters in a text to `hashes` and gives their number. */
type HashRuns = (chars: Uint8Array, start: number, end: number, hashes: Uint16Array) => number;

/** Runs of 4 bytes. */
function byteRuns(caseless: boolean): HashRuns {
	const map = Uint8Array.from({ length: 256 }, (_, byte) => (caseless && byte >= 65 && byte <= 90 ? byte + 32 : byte));
	return (chars, start, end, hashes) => {
		let count = 0;
		let run = 0;
		for (let at = start; at < end; at++) {
			run = (run >>> 8) | (map[chars[at]!]! << 24);
			if (at >= start + 3) hashes[count++] = crc32cWords(-1, run, 0);
		}
		return count;
	};
}

/** For each length of a character, the bits that stay when case does not matter. That is right for ASCII and most of Cyrillic. */
const caselessMasks = [0, ~0x20, ~0x2001, ~0x202001, ~0x20202001];

/** Runs of 3 characters. */
function characterRuns(caseless: boolean): HashRuns {
	return (chars, start, end, hashes) => {
		let first = 0;
		let second = 0;
		let read = 0;
		for (let at = start; at < end; read++) {
			const length = Math.min(promisedLength(chars[at]!), end - at);
			let code = 0;
			for (let i = 0; i < length; i++) code |= chars[at + i]! << (8 * i);
			if (caseless) code &= caselessMasks[length]!;
			at += length;
			if (read >= 2) hashes[read - 2] = crc32cWords(code, second, first);
			first = second;
			second = code;
		}
		return Math.max(read - 2, 0);
	};
}

/** `isDistance` counts what only one of the texts has, otherwise it is about what the haystack has of the needle. */
function similarityFunction(name: string, hashRuns: HashRuns, isDistance: boolean): FunctionDefinition {
	const refuse = (what: string) =>
		new DbError("TOO_LARGE_STRING_SIZE", `String size of ${what} is too big for function ${name}. Should be at most ${maxSize}`);
	return {
		name,
		arity: 2,
		ownConstants: true,
		returnType(args) {
			for (const { type } of args) if (type.id !== "string") illegalType({ name }, type);
			return types.float32;
		},
		execute([haystack, needle], _resultType, rows) {
			const haystacks = textsOf(haystack!.column);
			const needles = textsOf(needle!.column);
			const size = ({ offsets }: Texts, row: number) => offsets[row + 1]! - offsets[row]!;
			if (needles.step === 0 && size(needles, 0) > maxSize) throw refuse("needle");
			if (haystacks.step === 0 && needles.step === 1 && size(haystacks, 0) > maxSize) throw refuse("haystack");
			const isConst = haystacks.step + needles.step === 0;
			const result = new Float32Array(isConst ? 1 : rows);
			// How often the needle has each run. It is all 0 again after a row, unless the needle stays the same.
			const counts = new Int32Array(65536);
			const needleHashes = new Uint16Array(maxSize);
			const hashes = new Uint16Array(maxSize);
			let needleRuns = 0;
			for (let row = 0; row < result.length; row++) {
				const from = haystacks.offsets[row * haystacks.step]!;
				const to = haystacks.offsets[row * haystacks.step + 1]!;
				const needleRow = row * needles.step;
				if (to - from > maxSize || size(needles, needleRow) > maxSize) {
					result[row] = isDistance ? 1 : 0;
					continue;
				}
				if (row === 0 || needles.step === 1) {
					needleRuns = hashRuns(needles.chars, needles.offsets[needleRow]!, needles.offsets[needleRow + 1]!, needleHashes);
					for (let i = 0; i < needleRuns; i++) counts[needleHashes[i]!]!++;
				}
				const runs = hashRuns(haystacks.chars, from, to, hashes);
				let common = 0;
				for (let i = 0; i < runs; i++) if (counts[hashes[i]!]!-- > 0) common++;
				for (let i = 0; i < runs; i++) counts[hashes[i]!]!++;
				if (needles.step === 1) for (let i = 0; i < needleRuns; i++) counts[needleHashes[i]!] = 0;
				result[row] = isDistance
					? (needleRuns + runs - 2 * common) / Math.max(needleRuns + runs, 1)
					: 1 - Math.fround((needleRuns - common) / Math.max(needleRuns, 1));
			}
			const column = new ColumnVector("f32", result);
			return isConst ? new ColumnConst(column, rows) : column;
		},
	};
}

const variants: readonly [suffix: string, runs: HashRuns][] = [
	["", byteRuns(false)],
	["_case_insensitive", byteRuns(true)],
	["_utf8", characterRuns(false)],
	["_case_insensitive_utf8", characterRuns(true)],
];

for (const [suffix, runs] of variants) {
	register(similarityFunction(`ngram_distance${suffix}`, runs, true), similarityFunction(`ngram_search${suffix}`, runs, false));
}
