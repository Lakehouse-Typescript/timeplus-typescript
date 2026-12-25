import { type Column, ColumnNullable } from "../../columns/index.ts";
import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { numberWords } from "../../processors/hash-table/packing.ts";
import type { DictionaryArguments, Found } from "../dictionary.ts";
import { ArenaSize, addStrings, arraySize } from "../memory.ts";
import { refuseRange } from "./checks.ts";
import { registerSimpleLayout } from "./registry.ts";
import { RowsDictionary } from "./rows.ts";

/** Bytes of what Proton has for each attribute besides its values. */
const ATTRIBUTE_BYTES = 136;
const NULL_SET_BYTES = 256 * 8;

/** The values lie in arrays at the place that the key says. Keys have to be small numbers. */
class FlatDictionary extends RowsDictionary {
	readonly typeName = "Flat";
	readonly #firstSize: number;
	readonly #maxSize: number;
	/** The number of the last row with a key, by key, or -1. */
	#rows = new Int32Array(0);
	/** Keys that had a null once, by attribute. */
	#nulls: (Set<number> | undefined)[] = [];
	#count = 0;

	constructor(args: DictionaryArguments) {
		super(args);
		const { layoutOptions } = args.config;
		this.#firstSize = layoutOptions.number("initial_array_size", 1024);
		this.#maxSize = layoutOptions.number("max_array_size", 500000);
	}

	get elementCount(): number {
		return this.#count;
	}

	/** All rows are kept at first, because one that comes later takes the place of those before. */
	protected addKeys(_keys: readonly Column[], { rows }: Block): Int32Array {
		return Int32Array.from({ length: rows }, (_, row) => row);
	}

	protected override finish(): void {
		const words = numberWords(this.keys[0]!);
		const count = words.length / 2;
		let size = 0;
		for (let row = 0; row < count; row++) {
			const key = words[2 * row]! >>> 0;
			if (words[2 * row + 1] !== 0 || key >= this.#maxSize) {
				throw new DbError("ARGUMENT_OUT_OF_BOUND", `${this.fullName}: identifier should be less than ${this.#maxSize}`);
			}
			size = Math.max(size, key + 1);
		}
		const rows = new Int32Array(size).fill(-1);
		for (let row = 0; row < count; row++) rows[words[2 * row]!] = row;
		this.#rows = rows;
		this.#count = this.order().length;
		if (this.#count < count) this.#keepNulls(words);
	}

	/** A key that has had a null stays null, whatever comes after. */
	#keepNulls(words: Int32Array): void {
		this.#nulls = this.columns.map((column) => {
			if (!(column instanceof ColumnNullable)) return undefined;
			const keys = new Set<number>();
			for (let row = 0; row < column.size; row++) if (column.nulls[row] !== 0) keys.add(words[2 * row]!);
			return keys;
		});
		this.columns = this.columns.map((column, i) => {
			if (!(column instanceof ColumnNullable)) return column;
			const nulls = column.nulls.slice();
			for (const key of this.#nulls[i]!) nulls[this.#rows[key]!] = 1;
			return new ColumnNullable(column.nested, nulls);
		});
	}

	protected order(): Uint32Array {
		return new Uint32Array(this.#rows.filter((row) => row >= 0));
	}

	find([key]: readonly Column[]): Found {
		const words = numberWords(key!);
		const rows = this.#rows;
		const places = new Int32Array(key!.size);
		for (let i = 0; i < places.length; i++) {
			const at = words[2 * i]! >>> 0;
			places[i] = words[2 * i + 1] === 0 && at < rows.length ? rows[at]! : -1;
		}
		return this.foundRows(places);
	}

	/** Memory for the values of an attribute, by the size of one value. */
	#arraySize(valueSize: number): { readonly capacity: number; readonly bytes: number } {
		const count = this.#rows.length;
		if (count > this.#firstSize) return arraySize(valueSize, count);
		return { capacity: this.#firstSize, bytes: arraySize(valueSize, 0).bytes + this.#firstSize * valueSize };
	}

	override get loadFactor(): number {
		return this.#count / this.#arraySize(this.valueSizes.at(-1) ?? 0).capacity;
	}

	get bytesAllocated(): number {
		const arena = new ArenaSize();
		const { size: rows } = this.keys[0]!;
		for (const column of this.columns) addStrings([arena], new Uint8Array(rows), [column], 0, rows);
		let bytes = 0;
		for (const [i, size] of this.valueSizes.entries()) {
			const column = this.columns[i]!;
			bytes += ATTRIBUTE_BYTES + this.#arraySize(size).bytes;
			if (column instanceof ColumnNullable) bytes = NULL_SET_BYTES;
		}
		return bytes + this.extraBytes + arena.bytes;
	}
}

registerSimpleLayout(
	"flat",
	(args) => {
		refuseRange(args);
		return new FlatDictionary(args);
	},
	{ hasComplex: false },
);
