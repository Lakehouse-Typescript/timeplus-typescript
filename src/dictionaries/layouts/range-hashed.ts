import { type Column, ColumnNullable, concatColumns, type Value } from "../../columns/index.ts";
import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { selectRows } from "../../functions/core/select.ts";
import { fixedWidth } from "../../processors/hash-table/packing.ts";
import { sortPermutation } from "../../processors/sort/permutation.ts";
import { type DataType, isInteger } from "../../types/index.ts";
import type { DictionaryArguments, Found } from "../dictionary.ts";
import { IntervalTrees } from "../interval-trees.ts";
import { type KeyIndex, makeKeyIndex } from "../key-index.ts";
import { ArenaSize, addStrings } from "../memory.ts";
import { layoutError } from "./checks.ts";
import { registerLayouts } from "./registry.ts";
import { RowsDictionary } from "./rows.ts";

/** Bytes of what Proton has for each attribute besides its values. */
const ATTRIBUTE_BYTES = 72;
/** Bytes of a tree, of a node of it without its middle, and of the number that an interval has. */
const TREE_BYTES = 64;
const NODE_BYTES = 16;
const NUMBER_BYTES = 8;

const alignTo8 = (bytes: number): number => 8 * Math.ceil(bytes / 8);

/** Integers that types without one of their own in the name are kept as. */
const storageTypes: Readonly<Record<string, string>> = {
	bool: "uint8",
	enum8: "int8",
	enum16: "int16",
	date: "uint16",
	date32: "int32",
	datetime: "uint32",
};

/** What stands for an end that is null. Decimals have no limits in Proton, and the least float is the least one above 0. */
function limitsOf(type: DataType): readonly [least: Value, greatest: Value] {
	if (type.id === "float32") return [2 ** -126, (2 - 2 ** -23) * 2 ** 127];
	if (type.id === "float64") return [2 ** -1022, Number.MAX_VALUE];
	const name = isInteger(type) ? type.id : storageTypes[type.id];
	const [, unsigned, size] = /^(u?)int(\d+)$/.exec(name ?? "") ?? [];
	if (size === undefined) return [type.defaultValue(), type.defaultValue()];
	const bits = BigInt(size);
	const [least, greatest] = unsigned ? [0n, (1n << bits) - 1n] : [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n];
	return bits <= 32n ? [Number(least), Number(greatest)] : [least, greatest];
}

/** Puts values in the place of nulls. */
function fillNulls(column: Column, type: DataType, value: Value): Column {
	if (!(column instanceof ColumnNullable)) return column;
	if (!column.nulls.includes(1)) return column.nested;
	return selectRows(column.nulls, [column.nested, type.constant(value, column.size)], column.size);
}

/** Numbers for the values of a column that compare like the values themselves. */
class Ranks {
	/** The values without repetitions, in order. */
	readonly #values: Column;
	/** By row twice the place of its value and one more, so that there is a number between any two. */
	readonly ofRows: Int32Array;

	constructor(column: Column) {
		const { size } = column;
		const order = sortPermutation([{ column, direction: 1, nullsDirection: 1 }], size) ?? Uint32Array.from({ length: size }, (_, i) => i);
		this.ofRows = new Int32Array(size);
		const firsts: number[] = [];
		for (let i = 0; i < size; i++) {
			const row = order[i]!;
			if (i === 0 || column.compare(order[i - 1]!, column, row, 1) !== 0) firsts.push(row);
			this.ofRows[row] = 2 * firsts.length - 1;
		}
		this.#values = column.gather(Uint32Array.from(firsts));
	}

	/** The number that a value of another column has among them. */
	of(column: Column, row: number): number {
		const values = this.#values;
		let low = 0;
		let high = values.size;
		while (low < high) {
			const middle = (low + high) >>> 1;
			const difference = values.compare(middle, column, row, 1);
			if (difference === 0) return 2 * middle + 1;
			if (difference < 0) low = middle + 1;
			else high = middle;
		}
		return 2 * low;
	}
}

/** Several rows for a key, each of which holds for a range of values. */
class RangeHashedDictionary extends RowsDictionary {
	readonly #index: KeyIndex;
	readonly #nullIsOpen: boolean;
	readonly #takesGreatest: boolean;
	readonly #keyNumbers: Int32Array[] = [];
	#ranks!: Ranks;
	#trees!: IntervalTrees;
	/** Rows whose range ends before it begins. They are only there to be read. */
	#invalid: Uint32Array = new Uint32Array(0);

	constructor(args: DictionaryArguments) {
		super(args);
		const { layoutOptions, structure } = args.config;
		this.#nullIsOpen = layoutOptions.flag("convert_null_range_bound_to_open", true);
		this.#takesGreatest = layoutOptions.text("range_lookup_strategy", "min") === "max";
		if (structure.hierarchy) {
			throw new DbError("BAD_ARGUMENTS", `Hierarchical attributes not supported by ${this.fullName} dictionary.`);
		}
		this.#index = makeKeyIndex(this.isSimple);
	}

	get typeName(): string {
		return this.isSimple ? "RangeHashed" : "ComplexKeyRangeHashed";
	}

	/** The ends of the range are read together with the key. */
	protected override get keyCount(): number {
		return super.keyCount + 2;
	}

	get elementCount(): number {
		return this.keys[0]!.size;
	}

	override get hasRange(): boolean {
		return true;
	}

	protected addKeys(columns: readonly Column[], { rows }: Block): Int32Array {
		const ends = columns.slice(-2);
		let keys = columns.slice(0, -2);
		let kept = Int32Array.from({ length: rows }, (_, row) => row);
		if (!this.#nullIsOpen) {
			const isNull = (row: number) => ends.some((end) => end instanceof ColumnNullable && end.nulls[row] !== 0);
			kept = kept.filter((row) => !isNull(row));
			if (kept.length < rows) keys = keys.map((key) => key.gather(kept));
		}
		this.#index.add(keys, kept.length);
		this.#keyNumbers.push(this.#index.find(keys, kept.length));
		return kept;
	}

	protected override finish(): void {
		const { type } = this.structure.range!.min;
		const limits = limitsOf(type);
		const count = super.keyCount;
		const [left, right] = this.keys.slice(count).map((column, i) => fillNulls(column, type, limits[i]!)) as [Column, Column];
		this.keys = [...this.keys.slice(0, count), left, right];
		const rows = left.size;
		this.#ranks = new Ranks(concatColumns([left, right]));
		const lefts = this.#ranks.ofRows.subarray(0, rows);
		const rights = this.#ranks.ofRows.subarray(rows);
		const sets = new Int32Array(rows);
		const invalid: number[] = [];
		let start = 0;
		for (const numbers of this.#keyNumbers) {
			sets.set(numbers, start);
			start += numbers.length;
		}
		for (let row = 0; row < rows; row++) {
			if (lefts[row]! <= rights[row]!) continue;
			sets[row] = -1;
			invalid.push(row);
		}
		this.#invalid = Uint32Array.from(invalid);
		this.#trees = new IntervalTrees(sets, lefts, rights, this.#index.size);
		this.#keyNumbers.length = 0;
	}

	find(columns: readonly Column[]): Found {
		const points = columns.at(-1)!.full();
		const places = this.#index.find(columns.slice(0, -1), points.size);
		for (let row = 0; row < places.length; row++) {
			if (places[row]! >= 0) places[row] = this.#trees.find(places[row]!, this.#ranks.of(points, row), this.#takesGreatest);
		}
		return this.foundRows(places);
	}

	protected order(): Uint32Array {
		const numbers = new Uint32Array(this.elementCount);
		let at = 0;
		for (const key of this.#index.order()) at = this.#trees.order(key, numbers, at);
		numbers.set(this.#invalid, at);
		return numbers;
	}

	protected override namedKeys(rows: Uint32Array): Map<string, Column> {
		const { min, max } = this.structure.range!;
		const [left, right] = this.keys.slice(-2);
		return super.namedKeys(rows).set(min.name, left!.gather(rows)).set(max.name, right!.gather(rows));
	}

	override get loadFactor(): number {
		return this.elementCount / this.#index.capacity;
	}

	get bytesAllocated(): number {
		const { elementCount: rows } = this;
		const endBytes = fixedWidth(this.keys.at(-1)!);
		let bytes = this.#index.capacity * (TREE_BYTES + (this.isSimple ? 8 : 24));
		bytes += this.#trees.nodeCount * (NODE_BYTES + alignTo8(endBytes)) + 2 * this.#trees.size * (alignTo8(2 * endBytes) + NUMBER_BYTES);
		for (const [i, size] of this.valueSizes.entries()) {
			bytes += ATTRIBUTE_BYTES + rows * size + (this.columns[i] instanceof ColumnNullable ? rows : 0);
		}
		const arena = new ArenaSize();
		addStrings([arena], new Uint8Array(rows), [this.writtenKeys(), ...this.columns], 0, rows);
		return bytes + this.extraBytes + arena.bytes;
	}
}

registerLayouts("range_hashed", (args) => {
	if (!args.config.structure.range) {
		const layout = args.config.structure.id ? "range_hashed" : "complex_key_range_hashed";
		const message = `dictionary of layout '${layout}' requires .structure.range_min and .structure.range_max`;
		throw layoutError("BAD_ARGUMENTS", args, message);
	}
	return new RangeHashedDictionary(args);
});
