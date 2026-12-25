import { type Column, ColumnNullable } from "../../columns/index.ts";
import type { Block } from "../../common/block.ts";
import type { DictionaryArguments, Found } from "../dictionary.ts";
import { type KeyIndex, makeKeyIndex } from "../key-index.ts";
import { ArenaSize, addStrings, arraySize, sumOf } from "../memory.ts";
import { checkKind, readShards, refuseRange } from "./checks.ts";
import { registerLayouts } from "./registry.ts";
import { RowsDictionary } from "./rows.ts";

/** Bytes of what Proton has for each attribute besides its values. */
const ATTRIBUTE_BYTES = 72;
const ARRAY_BYTES = 24;

/** One hash table for the keys, and an array for each attribute. */
class HashedArrayDictionary extends RowsDictionary {
	readonly #index: KeyIndex;
	readonly #shards: number;
	#rowCount = 0;

	constructor(args: DictionaryArguments) {
		super(args);
		this.#shards = readShards(args);
		this.#index = makeKeyIndex(this.isSimple, "fast", this.#shards);
	}

	get typeName(): string {
		return this.isSimple ? "HashedArray" : "ComplexHashedArray";
	}

	get elementCount(): number {
		return this.#index.size;
	}

	protected addKeys(keys: readonly Column[], { rows }: Block): Int32Array {
		this.#rowCount += rows;
		this.#index.reserve(this.#rowCount);
		return this.#index.add(keys, rows);
	}

	find(keys: readonly Column[]): Found {
		return this.foundRows(this.#index.find(keys, keys[0]!.size));
	}

	/** Several attributes are looked up at once. */
	protected override countLookups(names: readonly string[], found: Found, isLazy: boolean): void {
		super.countLookups(names.slice(0, 1), found, isLazy);
	}

	protected order(): Uint32Array {
		return this.#index.order();
	}

	/** One part after the other, and in each the rows as they came. */
	protected override hierarchyOrder(): Uint32Array {
		const tables = this.#index.tablesOfKeys();
		return Uint32Array.from(tables.keys()).sort((a, b) => tables[a]! - tables[b]! || a - b);
	}

	/** What the arrays of an attribute take, by the size of a value. */
	#arraySize(valueSize: number): { readonly capacity: number; readonly bytes: number } {
		let capacity = 0;
		let bytes = 0;
		for (const count of this.#index.tableSizes) {
			// Lists of values have no room to spare at their ends.
			const isList = valueSize === 24;
			const size = isList
				? { capacity: count === 0 ? 0 : 2 ** Math.ceil(Math.log2(count)), bytes: 24 * count }
				: arraySize(valueSize, count);
			capacity += size.capacity;
			bytes += size.bytes + ARRAY_BYTES;
		}
		return { capacity, bytes };
	}

	override get loadFactor(): number {
		const sizes = this.valueSizes;
		const cells = sizes.reduce((sum, size) => sum + this.#arraySize(size).capacity, 0);
		return this.elementCount / Math.floor(cells / Math.max(1, sizes.length));
	}

	get bytesAllocated(): number {
		let bytes = this.elementCount;
		for (const [i, size] of this.valueSizes.entries()) {
			bytes += ATTRIBUTE_BYTES + this.#arraySize(size).bytes;
			if (this.columns[i] instanceof ColumnNullable) bytes += this.elementCount;
		}
		return bytes + this.extraBytes + this.#stringBytes();
	}

	#stringBytes(): number {
		const arenas = Array.from({ length: this.#shards }, () => new ArenaSize());
		addStrings(arenas, this.#index.tablesOfKeys(), [this.writtenKeys(), ...this.columns], 0, this.elementCount);
		return sumOf(arenas);
	}
}

registerLayouts("hashed_array", (args) => {
	checkKind(args, "hashed array");
	refuseRange(args);
	return new HashedArrayDictionary(args);
});
