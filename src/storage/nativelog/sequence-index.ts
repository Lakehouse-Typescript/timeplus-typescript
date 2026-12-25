import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import type { Files, OpenFile } from "../files.ts";

const PAIR_SIZE = 16;
const LARGEST_FILE = 8 << 20;

interface IndexFile {
	readonly path: string;
	readonly keys: number[];
	readonly values: number[];
}

/** Position of the first item that is greater than `value`. */
function after(sorted: readonly number[], value: number): number {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (sorted[middle]! <= value) low = middle + 1;
		else high = middle;
	}
	return low;
}

/**
 * Pairs of numbers in a file, both of which only grow, so that one can be looked up by the other. The newest pairs may be lost in a
 * crash.
 */
export class SequenceIndex {
	readonly #files: Files;
	readonly #path: string;
	readonly #parts: IndexFile[];
	#file: OpenFile | undefined;

	constructor(files: Files, path: string) {
		this.#files = files;
		this.#path = path;
		const slash = path.lastIndexOf("/");
		const prefix = `${path.slice(slash + 1)}.`;
		const older = files
			.list(path.slice(0, Math.max(0, slash)))
			.filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
			.map((name) => Number(name.slice(prefix.length)))
			.sort((a, b) => a - b);
		this.#parts = older.map((number) => this.#load(`${path}.${number}`));
		if (!files.exists(path)) files.write(path, new Uint8Array(0));
		this.#parts.push(this.#load(path));
	}

	/** Reads the pairs of a file. After a crash there may be something else at its end, which is cut off. */
	#load(path: string): IndexFile {
		const keys: number[] = [];
		const values: number[] = [];
		const input = new ByteReader(this.#files.read(path));
		const size = input.remaining;
		while (input.remaining >= PAIR_SIZE) {
			const [key, value] = [Number(input.i64()), Number(input.i64())];
			if (keys.length > 0 && (key <= keys.at(-1)! || value < values.at(-1)!)) break;
			keys.push(key);
			values.push(value);
		}
		if (keys.length * PAIR_SIZE < size) this.#cut(path, keys.length);
		return { path, keys, values };
	}

	#cut(path: string, pairs: number): void {
		const file = this.#files.open(path, "write");
		file.truncate(pairs * PAIR_SIZE);
		file.sync();
		file.close();
	}

	get #current(): IndexFile {
		return this.#parts.at(-1)!;
	}

	/** The newest pair. */
	last(): { key: number; value: number } | undefined {
		const part = this.#parts.findLast(({ keys }) => keys.length > 0);
		return part && { key: part.keys.at(-1)!, value: part.values.at(-1)! };
	}

	/** Adds a pair if its key is greater than all others. */
	add(key: number, value: number): void {
		const last = this.last();
		if (last && key <= last.key) return;
		if (this.#current.keys.length * PAIR_SIZE >= LARGEST_FILE) this.#roll();
		const output = new ByteWriter(PAIR_SIZE);
		output.u64(BigInt(key));
		output.u64(BigInt(value));
		this.#file ??= this.#files.open(this.#path, "write");
		this.#file.append(output.view());
		this.#current.keys.push(key);
		this.#current.values.push(value);
	}

	#roll(): void {
		this.close();
		const { keys, values } = this.#parts.pop()!;
		const number = this.#parts.length === 0 ? 1 : Number(this.#parts.at(-1)!.path.slice(this.#path.length + 1)) + 1;
		const path = `${this.#path}.${number}`;
		this.#files.rename(this.#path, path);
		this.#parts.push({ path, keys, values }, { path: this.#path, keys: [], values: [] });
	}

	/** The pair with the largest key up to `key`. */
	floor(key: number): { key: number; value: number } | undefined {
		for (const { keys, values } of this.#parts.toReversed()) {
			const position = after(keys, key) - 1;
			if (position >= 0) return { key: keys[position]!, value: values[position]! };
		}
		return undefined;
	}

	/** Removes the pairs at the end whose key (or value) is `start` or more. */
	trim(start: number, by: "keys" | "values" = "keys"): void {
		this.close();
		while (this.#parts.length > 1 && this.#parts.at(-2)![by][0]! >= start) this.#files.remove(this.#parts.splice(-2, 1)[0]!.path);
		for (const part of this.#parts) {
			const kept = after(part[by], start - 1);
			if (kept === part.keys.length) continue;
			part.keys.length = kept;
			part.values.length = kept;
			this.#cut(part.path, kept);
		}
	}

	/** Removes older files that only have pairs whose key (or value) is less than `start`. */
	trimHead(start: number, by: "keys" | "values" = "keys"): void {
		while (this.#parts.length > 1 && (this.#parts[0]![by].at(-1) ?? 0) < start) this.#files.remove(this.#parts.shift()!.path);
	}

	close(): void {
		this.#file?.close();
		this.#file = undefined;
	}
}
