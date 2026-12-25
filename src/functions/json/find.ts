import { type Kernels, kernels } from "../../common/kernels/index.ts";
import type { JsonKind } from "../../serialization/json-document.ts";
import type { Texts } from "../text/texts.ts";

/** Fewer rows are not worth the preparation. */
const LEAST_ROWS = 16;
const MOST_ROWS = 4096;
/** So many bytes of texts go into the memory of the kernel at once if there are several of them. One text may have more. */
const USUAL_BYTES = 1 << 18;
const MOST_BYTES = 1 << 24;
/** The kernel keeps notes at the beginning of the memory. */
const NOTES = 2048;
const MOST_STEPS = 64;
const MOST_NAME_BYTES = 1024;
const RESULT_WORDS = 6;
/** The kernel wants them behind the last text. */
const ZEROS = 16;

/** What there may be instead of a {@link JsonKind}: a string with a backslash, nothing, or a text that only the parser understands. */
export const Found = { escaped: 22, nothing: -1, unclear: -2 } as const;

/** The value of one row. A whole number is there with its lower and upper 32 bits. */
export interface FoundValue {
	kind: JsonKind | (typeof Found)[keyof typeof Found];
	/** Where the value is in the bytes of all texts, a string with its quotation marks. */
	start: number;
	end: number;
	low: number;
	high: number;
}

/** A name, or a position from 0 on. */
export type Step = Uint8Array | number;

/** Finds values in JSON texts with a kernel, which checks all of a text but only keeps the value that is wanted. */
export class JsonFinder {
	readonly #kernels: Kernels;
	readonly #path: Uint8Array;
	readonly #steps: number;
	/** The memory is not ours for long. */
	readonly #results = new Int32Array(MOST_ROWS * RESULT_WORDS);
	readonly #value: FoundValue = { kind: Found.nothing, start: 0, end: 0, low: 0, high: 0 };

	private constructor(quick: Kernels, steps: readonly Step[]) {
		this.#kernels = quick;
		this.#steps = steps.length;
		const records = new Int32Array(steps.length * 2);
		const names: number[] = [];
		for (const [i, step] of steps.entries()) {
			const isName = typeof step !== "number";
			records[2 * i] = isName ? NOTES + records.byteLength + names.length : step;
			records[2 * i + 1] = isName ? step.length : -1;
			if (isName) names.push(...step);
		}
		// What follows begins at a multiple of 8.
		this.#path = new Uint8Array(Math.ceil((records.byteLength + names.length) / 8) * 8);
		this.#path.set(new Uint8Array(records.buffer));
		this.#path.set(names, records.byteLength);
	}

	/** Undefined if a kernel cannot do it, or if that would not be worth it. */
	static make(rows: number, steps: readonly Step[]): JsonFinder | undefined {
		if (rows < LEAST_ROWS || steps.length > MOST_STEPS) return undefined;
		const isSimple = (step: Step): boolean =>
			typeof step === "number"
				? step >= 0
				: step.length <= MOST_NAME_BYTES && step.every((byte) => byte >= 32 && byte !== 34 && byte !== 92);
		const quick = steps.every(isSimple) ? kernels() : undefined;
		return quick && new JsonFinder(quick, steps);
	}

	/** Shows what each row from `row` on has, up to the first text that is too large. Gives the number of that row. The value changes with the next one. */
	forEach(texts: Texts, row: number, rows: number, visit: (value: FoundValue, row: number) => void): number {
		for (let count = 1; row < rows && count > 0; row += count) {
			count = this.#find(texts, row, rows);
			for (let i = 0; i < count; i++) visit(this.#at(i), row + i);
		}
		return row;
	}

	/** Looks into the texts of some rows from `row` on. Gives how many, which may be none if the next text is too large. */
	#find({ chars, offsets }: Texts, row: number, end: number): number {
		const first = offsets[row]!;
		let count = Math.min(MOST_ROWS, end - row);
		while (count > 1 && offsets[row + count]! - first > USUAL_BYTES) count = count >> 1;
		const bytes = offsets[row + count]! - first;
		if (bytes > MOST_BYTES) return 0;
		const resultsAt = NOTES + this.#path.length;
		const offsetsAt = resultsAt + 4 * RESULT_WORDS * count;
		const charsAt = offsetsAt + 4 * (count + 1);
		const memory = this.#kernels.bytes(charsAt + bytes + ZEROS);
		memory.set(this.#path, NOTES);
		memory.set(new Uint8Array(offsets.buffer, offsets.byteOffset + 4 * row, 4 * (count + 1)), offsetsAt);
		memory.set(chars.subarray(first, first + bytes), charsAt);
		memory.fill(0, charsAt + bytes, charsAt + bytes + ZEROS);
		this.#kernels.run.json_find(offsetsAt, count, charsAt - first, NOTES, this.#steps, resultsAt);
		this.#results.set(new Int32Array(memory.buffer, resultsAt, RESULT_WORDS * count));
		return count;
	}

	#at(i: number): FoundValue {
		const value = this.#value;
		const results = this.#results;
		const place = RESULT_WORDS * i;
		value.kind = results[place] as FoundValue["kind"];
		value.start = results[place + 1]!;
		value.end = results[place + 2]!;
		value.low = results[place + 4]!;
		value.high = results[place + 5]!;
		return value;
	}
}
