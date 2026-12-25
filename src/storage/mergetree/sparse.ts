import type { Column } from "../../columns/index.ts";
import { ColumnTuple } from "../../columns/index.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { getSerialization } from "../../serialization/index.ts";
import type { BulkReadOptions, BulkWriteOptions, Serialization, Substream, SubstreamPath } from "../../serialization/serialization.ts";
import { type DataType, isTuple } from "../../types/index.ts";

/** What is needed of a serialization to read and write columns of files. */
export type BulkSerialization = Pick<Serialization, "streams" | "writePrefix" | "writeBulk" | "writeSuffix" | "readPrefix" | "readBulk">;

const plainTypes = new Set<DataType["id"]>([
	...(["uint8", "uint16", "uint32", "uint64", "uint128", "uint256", "int8", "int16", "int32", "int64", "int128", "int256"] as const),
	...(["float32", "float64", "bool", "decimal32", "decimal64", "decimal128", "decimal256", "date", "date32", "datetime"] as const),
	...(["datetime64", "string", "fixed_string", "uuid", "ipv4", "ipv6", "enum8", "enum16", "interval", "tuple"] as const),
]);

/** True for types whose columns can leave out default values. Tuples do it for each of their elements. */
export const supportsSparse = (type: DataType): boolean => plainTypes.has(type.id);

/** How many rows of a column have the default value, estimated from every tenth row if there are more than 1000. */
function estimateDefaults(column: Column): number {
	const rows = column.size;
	const sampled = Math.trunc(rows * 0.1);
	let defaults = 0;
	if (rows <= 1000) {
		for (let row = 0; row < rows; row++) if (column.isDefaultAt(row)) defaults++;
		return rows === 0 ? 0 : Math.trunc((defaults / rows) * rows);
	}
	let checked = 0;
	for (let row = 0; row < rows; row++) {
		if (checked * rows > row * sampled) continue;
		if (column.isDefaultAt(row)) defaults++;
		checked++;
	}
	return Math.trunc((defaults / checked) * rows);
}

const numeric = new Set<DataType["id"]>([...plainTypes].filter((id) => !["string", "fixed_string", "tuple"].includes(id)));

/** True if default values of one type are default values after conversion to the other. */
function keepsDefaults(from: DataType, to: DataType): boolean {
	const isText = (type: DataType): boolean => type.id === "string" || type.id === "fixed_string";
	return from.equals(to) || (numeric.has(from.id) && numeric.has(to.id)) || (isText(from) && isText(to));
}

/** Counts of default values in one column, and whether they are left out in the file. */
export class ColumnSparsity {
	rows = 0;
	defaults = 0;
	sparse = false;
	/** For tuples. */
	readonly elements: readonly ColumnSparsity[] | undefined;
	readonly #type: DataType;

	constructor(type: DataType) {
		this.#type = type;
		this.elements = isTuple(type) ? type.elements.map((element) => new ColumnSparsity(element)) : undefined;
	}

	add(column: Column): void {
		const full = column.full();
		this.rows += full.size;
		this.defaults += estimateDefaults(full);
		this.elements?.forEach((element, i) => {
			element.add((full as ColumnTuple).elements[i]!);
		});
	}

	merge(other: ColumnSparsity): void {
		this.rows += other.rows;
		this.defaults += other.defaults;
		this.elements?.forEach((element, i) => {
			const theirs = other.elements?.[i];
			if (theirs) element.merge(theirs);
			else element.addDefaults(other.rows);
		});
	}

	addDefaults(rows: number): void {
		this.rows += rows;
		this.defaults += rows;
		this.elements?.forEach((element) => {
			element.addDefaults(rows);
		});
	}

	/** Leaves defaults out if more than `ratio` of the rows have them. */
	choose(ratio: number): void {
		this.sparse = this.rows > 0 && Math.min(this.defaults / this.rows, 1) > ratio && supportsSparse(this.#type);
		this.elements?.forEach((element) => {
			element.choose(ratio);
		});
	}

	/** Takes over whether defaults are left out from a column that had another type. */
	inherit(other: ColumnSparsity): void {
		this.sparse = other.sparse && supportsSparse(this.#type) && keepsDefaults(other.#type, this.#type);
		this.elements?.forEach((element, i) => {
			const theirs = other.elements?.[i];
			if (theirs) element.inherit(theirs);
		});
	}

	/** Takes over the counts and nothing else. */
	replaceCounts(other: ColumnSparsity): void {
		this.rows = other.rows;
		this.defaults = other.defaults;
		this.elements?.forEach((element, i) => {
			const theirs = other.elements?.[i];
			if (theirs) element.replaceCounts(theirs);
		});
	}

	clone(): ColumnSparsity {
		const copy = new ColumnSparsity(this.#type);
		copy.replaceCounts(this);
		copy.inherit(this);
		return copy;
	}

	/** True if anything in the column is not written the usual way. */
	get isSpecial(): boolean {
		return this.elements ? this.elements.some((element) => element.isSpecial) : this.sparse;
	}

	toJson(name?: string): string {
		const parts = [`"kind":"${this.sparse ? "Sparse" : "Default"}"`];
		if (name !== undefined) parts.push(`"name":${JSON.stringify(name).replaceAll("/", "\\/")}`);
		parts.push(`"num_defaults":${this.defaults}`, `"num_rows":${this.rows}`);
		if (this.elements) parts.push(`"subcolumns":[${this.elements.map((element) => element.toJson()).join(",")}]`);
		return `{${parts.join(",")}}`;
	}

	fromJson(json: SparsityJson): void {
		if (json.kind === undefined || json.num_defaults === undefined || json.num_rows === undefined) {
			throw new DbError("CORRUPTED_DATA", "Missed field 'kind' or 'num_defaults' or 'num_rows' in SerializationInfo of columns");
		}
		this.rows = json.num_rows;
		this.defaults = json.num_defaults;
		this.sparse = json.kind === "Sparse";
		if (!this.elements) return;
		if (!json.subcolumns)
			throw new DbError("CORRUPTED_DATA", "Missed field 'subcolumns' in SerializationInfo of columns SerializationInfoTuple");
		this.elements.forEach((element, i) => {
			element.fromJson(json.subcolumns![i] ?? {});
		});
	}

	wrap(serialization: BulkSerialization, elementSerialization: (type: DataType) => BulkSerialization): BulkSerialization {
		if (!this.isSpecial) return serialization;
		if (!this.elements) return new SparseSerialization(serialization, this.#type);
		const type = this.#type;
		if (!isTuple(type)) return serialization;
		const elements = this.elements.map((element, i) => element.wrap(elementSerialization(type.elements[i]!), elementSerialization));
		return new TupleSerialization(elements, type.names);
	}
}

interface SparsityJson {
	kind?: string;
	name?: string;
	num_defaults?: number;
	num_rows?: number;
	subcolumns?: SparsityJson[];
}

/** {@link ColumnSparsity} of the columns of a part: `serialization.json`. */
export class PartSparsity {
	readonly columns = new Map<string, ColumnSparsity>();

	/** `ratio` of 1 and more turns it off. */
	constructor(header: Header, ratio: number) {
		if (ratio >= 1) return;
		for (const { name, type } of header) if (supportsSparse(type)) this.columns.set(name, new ColumnSparsity(type));
	}

	get(name: string): ColumnSparsity | undefined {
		return this.columns.get(name);
	}

	/** How the values of a column are read and written. */
	serialization({ name, type }: NameAndType): BulkSerialization {
		const plain = getSerialization(type);
		return this.get(name)?.wrap(plain, getSerialization) ?? plain;
	}

	/** Adds counts of columns with the same names. */
	merge(other: PartSparsity): void {
		for (const [name, sparsity] of other.columns) this.columns.get(name)?.merge(sparsity);
	}

	choose(ratio: number): void {
		for (const sparsity of this.columns.values()) sparsity.choose(ratio);
	}

	/** Takes the counts of `other` and keeps how columns are written. Columns that are not there yet are copied. */
	replaceCounts(other: PartSparsity): void {
		for (const [name, sparsity] of other.columns) {
			const mine = this.columns.get(name);
			if (mine) mine.replaceCounts(sparsity);
			else this.columns.set(name, sparsity.clone());
		}
	}

	get size(): number {
		return this.columns.size;
	}

	toJson(): string {
		const names = [...this.columns.keys()].sort();
		return `{"columns":[${names.map((name) => this.columns.get(name)!.toJson(name)).join(",")}],"version":0}`;
	}

	/** Reads into the columns that are there; others are not of interest. */
	fromJson(text: string): void {
		const json = JSON.parse(text) as { version?: number; columns?: SparsityJson[] };
		if (json.version === undefined) throw new DbError("CORRUPTED_DATA", "Missed version of serialization infos");
		if (json.version > 0) {
			throw new DbError("CORRUPTED_DATA", `Unknown version of serialization infos (${json.version}). Should be less or equal than 0`);
		}
		for (const column of json.columns ?? []) {
			if (column.name === undefined) throw new DbError("CORRUPTED_DATA", "Missed field 'name' in SerializationInfo of columns");
			this.columns.get(column.name)?.fromJson(column);
		}
	}
}

const offsetsStep: Substream = { kind: "sparse_offsets" };
const elementsStep: Substream = { kind: "sparse_elements" };
/** Set in the number of defaults behind the last value of a granule. */
const END_OF_GRANULE = 2 ** 62;

/** Writes the positions of values that are not the default, and then only those values. */
class SparseSerialization implements BulkSerialization {
	readonly #nested: BulkSerialization;
	readonly #type: DataType;

	constructor(nested: BulkSerialization, type: DataType) {
		this.#nested = nested;
		this.#type = type;
	}

	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void {
		visit([...path, offsetsStep]);
		this.#nested.streams([...path, elementsStep], visit, column);
	}

	writePrefix(column: Column, path: SubstreamPath, options: BulkWriteOptions): unknown {
		return this.#nested.writePrefix(column, [...path, elementsStep], options);
	}

	writeBulk(column: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const rows: number[] = [];
		for (let row = start; row < end; row++) if (!column.isDefaultAt(row)) rows.push(row);
		const offsets = options.stream([...path, offsetsStep]);
		if (offsets) writeOffsets(offsets, rows, start, end);
		if (rows.length === 0) return;
		const values = column.gather(Int32Array.from(rows));
		this.#nested.writeBulk(values, 0, values.size, [...path, elementsStep], options, state);
	}

	writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		this.#nested.writeSuffix([...path, elementsStep], options, state);
	}

	readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown {
		return this.#nested.readPrefix([...path, elementsStep], options);
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column {
		const input = options.stream([...path, offsetsStep]);
		if (!input) return this.#type.createColumn();
		const { places, values } = readOffsets(input, rows);
		const column = this.#nested.readBulk(values, [...path, elementsStep], options, state);
		return column.gather(places);
	}
}

function writeOffsets(output: ByteWriter, rows: readonly number[], start: number, end: number): void {
	let next = start;
	for (const row of rows) {
		output.varUInt(row - next);
		next = row + 1;
	}
	output.varUInt(BigInt(end - next) + BigInt(END_OF_GRANULE));
}

/** For each row the number of its value, or -1 for the default. */
function readOffsets(input: ByteReader, rows: number): { places: Int32Array; values: number } {
	const places = new Int32Array(rows).fill(-1);
	let row = 0;
	let values = 0;
	// What is after the last value of a granule has to be read too, even if that is the last row.
	while (!input.atEnd) {
		let isLast = false;
		if (input.peek() < 128) row += input.u8();
		else {
			const group = input.varUInt64();
			isLast = group >= BigInt(END_OF_GRANULE);
			row += Number(isLast ? group - BigInt(END_OF_GRANULE) : group);
		}
		if (row >= rows) break;
		if (!isLast) places[row++] = values++;
	}
	return { places: row < rows ? places.subarray(0, row) : places, values };
}

/** A tuple in which each element has a serialization of its own. */
class TupleSerialization implements BulkSerialization {
	readonly #elements: readonly BulkSerialization[];
	readonly #steps: readonly Substream[];

	constructor(elements: readonly BulkSerialization[], names: readonly string[]) {
		this.#elements = elements;
		this.#steps = names.map((name) => ({ kind: "tuple_element", name }));
	}

	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void {
		const tuple = column as ColumnTuple | undefined;
		this.#elements.forEach((element, i) => {
			element.streams([...path, this.#steps[i]!], visit, tuple?.elements[i]);
		});
	}

	writePrefix(column: Column, path: SubstreamPath, options: BulkWriteOptions): unknown {
		const tuple = column as ColumnTuple;
		return this.#elements.map((element, i) => element.writePrefix(tuple.elements[i]!, [...path, this.#steps[i]!], options));
	}

	writeBulk(column: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const tuple = column as ColumnTuple;
		this.#elements.forEach((element, i) => {
			element.writeBulk(tuple.elements[i]!, start, end, [...path, this.#steps[i]!], options, (state as unknown[])[i]);
		});
	}

	writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		this.#elements.forEach((element, i) => {
			element.writeSuffix([...path, this.#steps[i]!], options, (state as unknown[])[i]);
		});
	}

	readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown {
		return this.#elements.map((element, i) => element.readPrefix([...path, this.#steps[i]!], options));
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column {
		const elements = this.#elements.map((element, i) =>
			element.readBulk(rows, [...path, this.#steps[i]!], options, (state as unknown[])[i]),
		);
		return new ColumnTuple(elements, elements[0]?.size ?? rows);
	}
}
