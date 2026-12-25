import {
	type Column,
	ColumnArray,
	ColumnLowCardinality,
	ColumnMap,
	ColumnNullable,
	ColumnObject,
	ColumnTuple,
	ColumnVariant,
} from "../columns/index.ts";
import { Block, type Header, type NamedColumn } from "../common/block.ts";
import { type ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import { decodeDataType, encodeDataType } from "../serialization/binary-types.ts";
import { formatSettingsFrom } from "../serialization/format-settings.ts";
import { type FormatSettings, getSerialization } from "../serialization/index.ts";
import { type BulkSerialization, ColumnSparsity } from "../storage/mergetree/sparse.ts";
import { type DataType, LowCardinalityType, NullableType, parseClickhouseType, parseType } from "../types/index.ts";
import { convertLowCardinality, decodeLowCardinality, withoutLowCardinality } from "./low-cardinality.ts";
import type { MissingValues } from "./missing-values.ts";

/** Versions of the protocol that changed the format. A version of 0 stands for data in files and in requests over HTTP. */
const revisionWithLowCardinality = 54405;
const revisionWithCustomSerialization = 54494;
const revisionWithNewObjects = 54472;
/** The same as {@link revisionWithCustomSerialization} for servers of ClickHouse, which count on their own. */
const clickhouseWithCustomSerialization = 54454;

/** What the TCP protocol says about a block besides its rows. */
export interface BlockInfo {
	readonly isOverflows: boolean;
	readonly bucket: number;
	/** Marks of streaming queries, which only servers and clients of Proton understand. */
	readonly marks?: readonly [flags: bigint, watermark: bigint, sequence: bigint];
}

/** Number of the field with the first of the marks. */
const FIRST_MARK = 100;

const usualInfo: BlockInfo = { isOverflows: false, bucket: -1 };

/** What to know about a server of ClickHouse to send blocks to it. */
export interface ClickHouseTypes {
	/** The types that columns have there, by name. */
	readonly typeNames: ReadonlyMap<string, string>;
}

/** Changes a column to another type. */
export type CastColumn = (column: Column, from: DataType, to: DataType) => Column;

/** Writes blocks one after the other. */
export class NativeWriter {
	readonly #output: ByteWriter;
	readonly #revision: number;
	readonly #settings: FormatSettings;
	readonly #removeLowCardinality: boolean;
	readonly #clickhouse: ClickHouseTypes | undefined;

	constructor(
		output: ByteWriter,
		revision = 0,
		settings: FormatSettings = formatSettingsFrom(new Settings()),
		removeLowCardinality = false,
		clickhouse?: ClickHouseTypes,
	) {
		this.#clickhouse = clickhouse;
		this.#output = output;
		this.#revision = revision;
		this.#settings = settings;
		this.#removeLowCardinality = removeLowCardinality || (revision > 0 && revision < revisionWithLowCardinality);
	}

	write(block: Block, info: BlockInfo = usualInfo): void {
		const output = this.#output;
		if (this.#revision > 0) {
			output.varUInt(1);
			output.u8(info.isOverflows ? 1 : 0);
			output.varUInt(2);
			output.i32(info.bucket);
			for (const [i, mark] of (info.marks ?? []).entries()) {
				output.varUInt(FIRST_MARK + i);
				output.u64(mark);
			}
			output.varUInt(0);
		}
		output.varUInt(block.columns.length);
		output.varUInt(block.rows);
		for (const column of block.columns) this.#writeColumn(column, block.rows);
	}

	#writeColumn({ name, type, column }: NamedColumn, rows: number): void {
		const output = this.#output;
		let values = column.full();
		let writtenType = type;
		if (this.#removeLowCardinality) {
			values = decodeLowCardinality(values);
			writtenType = withoutLowCardinality(type);
		}
		output.string(name);
		if (this.#settings.native.encodeTypes) encodeDataType(writtenType, output);
		else output.string(this.#clickhouse?.typeNames.get(name) ?? writtenType.name);
		if (this.#revision >= (this.#clickhouse ? clickhouseWithCustomSerialization : revisionWithCustomSerialization)) output.u8(0);
		if (rows === 0) return;
		const serialization = getSerialization(writtenType);
		const options = {
			stream: () => output,
			format: this.#settings,
			native: true,
			dictionaryLimit: 0,
			objectVersion1: this.#revision < revisionWithNewObjects,
		};
		const state = serialization.writePrefix(values, [], options);
		serialization.writeBulk(values, 0, rows, [], options, state);
		serialization.writeSuffix([], options, state);
	}
}

export interface NativeReaderOptions {
	readonly revision?: number;
	readonly settings?: FormatSettings;
	/** Columns that blocks are to have. Without it they have what the data has. */
	readonly header?: Header;
	/** Changes columns whose type is not that of the header. */
	readonly cast?: CastColumn;
	readonly missing?: MissingValues;
	/** The blocks come from a server of ClickHouse. */
	readonly fromClickhouse?: boolean;
}

/** Reads which columns leave out default values, for tuples also of their elements. */
export function readKinds(sparsity: ColumnSparsity, input: ByteReader): void {
	const kind = input.u8();
	if (kind > 1) throw new DbError("CORRUPTED_DATA", `Unknown serialization kind ${kind}`);
	sparsity.sparse = kind === 1;
	for (const element of sparsity.elements ?? []) readKinds(element, input);
}

/** How many rows have all of their values. Columns made of others have their size from the first of them, and the rest can be missing. */
function wholeRows(column: Column, rows: number): number {
	if (column.size < rows) return column.size;
	const least = (parts: readonly Column[]): number => parts.reduce((most, part) => Math.min(most, wholeRows(part, rows)), rows);
	const isWhole = (part: Column, size: number): boolean => wholeRows(part, size) >= size;
	if (column instanceof ColumnNullable) return wholeRows(column.nested, rows);
	if (column instanceof ColumnTuple) return least(column.elements);
	if (column instanceof ColumnMap) return wholeRows(column.nested, rows);
	if (column instanceof ColumnArray) return isWhole(column.data, column.offsets[rows]!) ? rows : 0;
	if (column instanceof ColumnObject) {
		return least([...column.typedPaths.values(), ...column.dynamicPaths.values(), column.sharedData]);
	}
	if (column instanceof ColumnVariant) {
		const { variants, discriminators, offsets } = column;
		const sizes = variants.map(() => 0);
		for (let row = 0; row < rows; row++) if (discriminators[row]! < sizes.length) sizes[discriminators[row]!] = offsets[row]! + 1;
		return variants.every((variant, i) => isWhole(variant, sizes[i]!)) ? rows : 0;
	}
	return rows;
}

/** Reads blocks one after the other. */
export class NativeReader {
	readonly #revision: number;
	readonly #settings: FormatSettings;
	readonly #options: NativeReaderOptions;
	readonly #types = new Map<string, DataType>();
	/** A block of which some columns have come. */
	#open: { readonly info: BlockInfo; readonly count: number; readonly rows: number; readonly columns: NamedColumn[] } | undefined;
	/** What the last block said about itself. */
	info: BlockInfo = usualInfo;

	constructor(options: NativeReaderOptions = {}) {
		this.#options = options;
		this.#revision = options.revision ?? 0;
		this.#settings = options.settings ?? formatSettingsFrom(new Settings());
	}

	/** Reads the next block; nothing if the input is at its end. If the input ends inside of the block, throws and leaves the position anywhere. */
	read(input: ByteReader): Block | undefined {
		if (input.atEnd) return undefined;
		this.#open = undefined;
		return this.readOn(input);
	}

	/**
	 * Reads the next block from an input that may not have all of it yet. If it ends inside of the block, this throws too, but the
	 * position is behind the last whole column. The next call, with more bytes, goes on from there.
	 */
	readOn(input: ByteReader): Block {
		const start = input.position;
		let done = start;
		try {
			this.#open ??= {
				info: this.#revision > 0 ? this.readInfo(input) : usualInfo,
				count: input.varUInt(),
				rows: input.varUInt(),
				columns: [],
			};
			const { info, count, rows, columns } = this.#open;
			done = input.position;
			while (columns.length < count) {
				const name = input.string();
				const type = this.#settings.native.decodeTypes ? decodeDataType(input) : this.#type(input.string());
				columns.push({ name, type, column: this.#readColumn(input, type, rows) });
				done = input.position;
			}
			this.#open = undefined;
			this.info = info;
			const { header } = this.#options;
			return new Block(header && (columns.length > 0 || rows > 0) ? this.#fit(columns, rows, header) : columns, rows);
		} catch (error) {
			input.position = done;
			throw error;
		}
	}

	readInfo(input: ByteReader): BlockInfo {
		let { isOverflows, bucket } = usualInfo;
		let marks: [bigint, bigint, bigint] | undefined;
		for (;;) {
			const field = input.varUInt();
			if (field === 0) return { isOverflows, bucket, ...(marks && { marks }) };
			if (field === 1) isOverflows = input.u8() !== 0;
			else if (field === 2) bucket = input.i32();
			else if (field >= FIRST_MARK && field < FIRST_MARK + 3) {
				marks ??= [0n, 0n, 0n];
				marks[field - FIRST_MARK] = input.u64();
			} else throw new DbError("UNKNOWN_BLOCK_INFO_FIELD", `Unknown BlockInfo field number: ${field}`);
		}
	}

	#type(name: string): DataType {
		let type = this.#types.get(name);
		if (!type) {
			type = this.#options.fromClickhouse ? parseClickhouseType(name) : parseType(name);
			this.#types.set(name, type);
		}
		return type;
	}

	#readColumn(input: ByteReader, type: DataType, rows: number): Column {
		let serialization: BulkSerialization = getSerialization(type);
		const since = this.#options.fromClickhouse ? clickhouseWithCustomSerialization : revisionWithCustomSerialization;
		if (this.#revision >= since && input.u8() !== 0) {
			const sparsity = new ColumnSparsity(type);
			readKinds(sparsity, input);
			serialization = sparsity.wrap(serialization, getSerialization);
		}
		if (rows === 0) return type.createColumn();
		const options = { stream: () => input, format: this.#settings, native: true };
		const state = serialization.readPrefix([], options);
		const column = serialization.readBulk(rows, [], options, state);
		const size = input.atEnd ? wholeRows(column, rows) : column.size;
		if (size !== rows) {
			throw new DbError("CANNOT_READ_ALL_DATA", `Cannot read all data in NativeReader. Rows read: ${size}. Rows expected: ${rows}`);
		}
		return column;
	}

	/** Brings the columns that were read into the order and the types of the header. */
	#fit(columns: readonly NamedColumn[], rows: number, header: Header): NamedColumn[] {
		const settings = this.#settings;
		const { missing, cast } = this.#options;
		const found = new Map<string, NamedColumn>();
		for (const read of columns) {
			const position = header.findIndex(({ name }) => name === read.name);
			if (position < 0) {
				if (!settings.skipUnknownFields) {
					throw new DbError("INCORRECT_DATA", `Unknown column with name ${read.name} found while reading data in Native format`);
				}
				continue;
			}
			const { type } = header[position]!;
			let fitted = read;
			if (settings.nullAsDefault) fitted = nullsToDefaults(read, type, position, missing);
			if (!type.equals(fitted.type)) {
				const { column, type: from } = fitted;
				if (settings.native.allowTypesConversion && cast) {
					try {
						fitted = { name: read.name, type, column: cast(column, from, type) };
					} catch (error) {
						if (error instanceof DbError) {
							error.addMessage(`while converting column "${read.name}" from type ${from.name} to type ${type.name}`);
						}
						throw error;
					}
				} else fitted = { name: read.name, type, column: convertLowCardinality(column, from, type) };
			}
			found.set(read.name, { ...fitted, type });
		}
		return header.map(({ name, type }, position) => {
			const column = found.get(name);
			if (column) return column;
			missing?.addRows(position, rows);
			return { name, type, column: type.defaults(rows) };
		});
	}
}

/** Puts default values in the place of nulls if the column to fill cannot hold null, and marks them as missing. */
export function nullsToDefaults(input: NamedColumn, target: DataType, position: number, missing: MissingValues | undefined): NamedColumn {
	const { name, type, column } = input;
	const inner = type instanceof LowCardinalityType ? type.nested : type;
	const targetInner = target instanceof LowCardinalityType ? target.nested : target;
	if (!(inner instanceof NullableType) || targetInner instanceof NullableType) return input;
	if (missing) {
		for (let row = 0; row < column.size; row++) if (column.isNullAt(row)) missing.add(position, row);
	}
	if (column instanceof ColumnLowCardinality) {
		const values = column.dictionary as ColumnNullable;
		return {
			name,
			type: new LowCardinalityType(inner.nested),
			column: new ColumnLowCardinality(withDefaults(values), column.indexes),
		};
	}
	return { name, type: inner.nested, column: withDefaults(column as ColumnNullable) };
}

function withDefaults({ nested, nulls }: ColumnNullable): Column {
	const rows = new Int32Array(nulls.length);
	let anyNull = false;
	for (let row = 0; row < rows.length; row++) {
		if (nulls[row] === 0) rows[row] = row;
		else {
			rows[row] = -1;
			anyNull = true;
		}
	}
	return anyNull ? nested.gather(rows) : nested;
}

/** A block as bytes, for data that is sent as a whole. */
export function encodeNative(blocks: Iterable<Block>, revision = 0, settings?: FormatSettings): Uint8Array {
	const output = new ByteWriter(4096);
	const writer = new NativeWriter(output, revision, settings);
	for (const block of blocks) writer.write(block);
	return output.copy();
}
