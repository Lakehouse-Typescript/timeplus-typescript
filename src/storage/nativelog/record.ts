import type { Column } from "../../columns/index.ts";
import { Block, type Header, type NamedColumn } from "../../common/block.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { blockSize, compressBlock, DEFAULT_BLOCK_SIZE, decompressBlock } from "../../common/compression/blocks.ts";
import type { CompressionCodec } from "../../common/compression/codec.ts";
import { DbError } from "../../common/errors.ts";
import { Settings } from "../../common/settings.ts";
import { NativeReader, NativeWriter, readKinds } from "../../formats/native.ts";
import { formatSettingsFrom } from "../../serialization/format-settings.ts";
import { type FormatSettings, getSerialization } from "../../serialization/index.ts";
import { ArrayType, type DataType, NullableType, types } from "../../types/index.ts";
import { type BulkSerialization, ColumnSparsity } from "../mergetree/sparse.ts";
import type { LogEntry } from "./entry.ts";

/** What a record does to a stream. All but `insert` have a block of their own form, see {@link controlHeaders}. */
export const operations = {
	insert: 60,
	alterPartition: 62,
	truncate: 63,
	rebuildIndex: 64,
	deleteRows: 65,
	optimize: 66,
	dropIndex: 67,
} as const;

export type Operation = (typeof operations)[keyof typeof operations];

const TCP_REVISION = 54473;
const NO_COMPRESSION = 0x02;

/** How the columns of a record are written. */
const SELF_CONTAINED = 0;
const ALL_COLUMNS = 1;
const SOME_COLUMNS = 2;

/** What stands before the rows of a record. */
export interface RecordHead {
	readonly operation: Operation;
	/** A record is dropped if there was one with the same key before. Empty if it has none. */
	readonly idempotentKey: string;
	/** Version of the definition that the stream had. */
	readonly schemaVersion: number;
}

export interface LogRecord extends RecordHead {
	readonly block: Block;
	/** Positions of the columns of the block in the definition, if it does not have all of them. */
	readonly positions?: readonly number[] | undefined;
}

export interface NewRecord extends LogRecord {
	readonly codec?: CompressionCodec | undefined;
}

const controlHeader = (...columns: Header): Header => [
	{ name: "_tp_version", type: types.uint16 },
	{ name: "_tp_flags", type: types.uint64 },
	...columns,
];

/** Columns of records that are not rows of the stream. */
export const controlHeaders: Readonly<Record<Exclude<Operation, typeof operations.insert>, Header>> = {
	[operations.alterPartition]: controlHeader({ name: "partition_command", type: types.string }),
	[operations.truncate]: controlHeader({ name: "truncate_query", type: types.string }),
	[operations.rebuildIndex]: controlHeader({ name: "index_name", type: types.string }),
	[operations.deleteRows]: controlHeader({ name: "predicates", type: types.string }),
	[operations.optimize]: controlHeader(
		{ name: "partition", type: types.string },
		{ name: "final", type: types.uint8 },
		{ name: "deduplicate", type: types.uint8 },
		{ name: "deduplicate_columns", type: new ArrayType(types.string) },
	),
	[operations.dropIndex]: controlHeader({ name: "drop_index_command", type: types.string }),
};

let sharedFormat: FormatSettings | undefined;
function format(): FormatSettings {
	sharedFormat ??= formatSettingsFrom(new Settings());
	return sharedFormat;
}

function writeColumn(output: ByteWriter, type: DataType, column: Column): void {
	const values = column.full();
	const serialization = getSerialization(type);
	const options = { stream: () => output, format: format(), native: true, dictionaryLimit: 0, objectVersion1: false };
	output.u8(0); // Nothing is left out.
	const state = serialization.writePrefix(values, [], options);
	serialization.writeBulk(values, 0, values.size, [], options, state);
	serialization.writeSuffix([], options, state);
}

function writeColumns(output: ByteWriter, { columns, rows }: Block, positions: readonly number[] | undefined): void {
	output.u16(columns.length);
	output.u32(rows);
	for (const position of positions ?? []) output.u16(position);
	for (const { type, column } of columns) writeColumn(output, type, column);
}

/** The bytes of a record, which become the data of an entry of the log. */
export function encodeRecord({ operation, idempotentKey, schemaVersion, block, positions, codec }: NewRecord): Uint8Array {
	const output = new ByteWriter(1024);
	output.varUInt(operation * 2 ** 8 + (codec?.method ?? NO_COMPRESSION) * 2 ** 24);
	output.string(idempotentKey);
	output.varUInt(schemaVersion);
	output.u8(schemaVersion === 0 ? SELF_CONTAINED : positions ? SOME_COLUMNS : ALL_COLUMNS);
	const target = codec ? new ByteWriter(1024) : output;
	if (schemaVersion === 0) new NativeWriter(target, TCP_REVISION).write(block);
	else writeColumns(target, block, positions);
	if (codec) {
		const bytes = target.view();
		for (let start = 0; start < bytes.length; start += DEFAULT_BLOCK_SIZE) {
			output.append(compressBlock(codec, bytes, start, Math.min(bytes.length, start + DEFAULT_BLOCK_SIZE)));
		}
	}
	return output.view();
}

function decompress(input: ByteReader): ByteReader {
	const output = new ByteWriter(input.remaining * 3);
	while (!input.atEnd) {
		const size = blockSize(input.bytes, input.position, input.end);
		if (size === undefined) throw new DbError("CANNOT_READ_ALL_DATA", "Cannot read all data of a compressed record");
		output.append(decompressBlock(input.take(size)));
	}
	return new ByteReader(output.view());
}

const fixedSizes = new Map<DataType["id"], number>([
	["bool", 1],
	["int8", 1],
	["uint8", 1],
	["int16", 2],
	["uint16", 2],
	["date", 2],
	["int32", 4],
	["uint32", 4],
	["float32", 4],
	["datetime", 4],
	["date32", 4],
	["ipv4", 4],
	["int64", 8],
	["uint64", 8],
	["float64", 8],
	["datetime64", 8],
	["int128", 16],
	["uint128", 16],
	["uuid", 16],
	["ipv6", 16],
	["int256", 32],
	["uint256", 32],
]);

/** Moves over a column that is not needed. Returns false if that is not possible without reading it. */
function skipColumn(input: ByteReader, type: DataType, rows: number): boolean {
	if (type instanceof NullableType) {
		const start = input.position;
		input.take(rows);
		if (skipColumn(input, type.nested, rows)) return true;
		input.position = start;
		return false;
	}
	const size = fixedSizes.get(type.id);
	if (size !== undefined) {
		input.take(size * rows);
		return true;
	}
	if (type.id !== "string") return false;
	for (let row = 0; row < rows; row++) input.take(input.varUInt());
	return true;
}

/** Reads the next column, or only moves over it. */
function readColumn(input: ByteReader, type: DataType, rows: number, isNeeded: boolean): Column | undefined {
	let serialization: BulkSerialization = getSerialization(type);
	if (input.u8() !== 0) {
		const sparsity = new ColumnSparsity(type);
		readKinds(sparsity, input);
		serialization = sparsity.wrap(serialization, getSerialization);
	} else if (!isNeeded && skipColumn(input, type, rows)) return undefined;
	const options = { stream: () => input, format: format(), native: true };
	const column = serialization.readBulk(rows, [], options, serialization.readPrefix([], options));
	if (column.size === rows) return column;
	throw new DbError(
		"CANNOT_READ_ALL_DATA",
		`Cannot read all data in NativeBlockInputStream. Rows read: ${column.size}. Rows expected: ${rows}`,
	);
}

function readHead(input: ByteReader): RecordHead & { readonly layout: number; readonly isCompressed: boolean } {
	const flags = input.varUInt();
	const idempotentKey = input.string();
	const schemaVersion = input.varUInt();
	const operation = (Math.floor(flags / 2 ** 8) & 0xffff) as Operation;
	return {
		operation,
		idempotentKey,
		schemaVersion,
		layout: input.u8(),
		isCompressed: Math.floor(flags / 2 ** 24) % 256 !== NO_COMPRESSION,
	};
}

/** What an entry of the log is about, without a look at its rows. */
export const headOf = ({ data, record }: LogEntry): RecordHead => record ?? readHead(new ByteReader(data));

const structureOf = (header: Header): string => header.map(({ name, type }) => `${name} ${type.name}`).join(", ");

/** Reads records of one stream. */
export class RecordReader {
	readonly #schemaOf: (version: number) => Header;
	readonly #wanted: Header | undefined;
	/** For versions of the definition: at which place of the result the column of each position goes. */
	readonly #targets = new Map<number, readonly (number | undefined)[]>();

	/**
	 * `schemaOf` gives the columns that a version of the definition had. Without `wanted` blocks have all columns of the version that
	 * they were written with.
	 */
	constructor(schemaOf: (version: number) => Header, wanted?: Header) {
		this.#schemaOf = schemaOf;
		this.#wanted = wanted;
	}

	/** The record of an entry of the log. */
	readEntry({ data, record }: LogEntry): LogRecord {
		return record ? { ...record, block: this.#adapt(record), positions: undefined } : this.read(data);
	}

	/** Gives a block that was not written and read the columns that {@link read} would give it. */
	#adapt({ schemaVersion, block, positions }: LogRecord): Block {
		if (schemaVersion === 0) return this.#pick(block);
		const schema = this.#schemaOf(schemaVersion);
		const targets = this.#targetsOf(schemaVersion, schema);
		const found = new Array<Column | undefined>((this.#wanted ?? schema).length);
		// Not by name, as a column can have got another one since.
		for (const [i, { column }] of block.columns.entries()) {
			const target = targets[positions?.[i] ?? i];
			if (target !== undefined) found[target] = column;
		}
		return this.#blockOf(schema, found, block.rows);
	}

	/** Puts together a block, with fillers for columns that are not there. */
	#blockOf(schema: Header, found: readonly (Column | undefined)[], rows: number): Block {
		const header = this.#wanted ?? schema;
		return new Block(
			header.map(({ name, type }, i): NamedColumn => ({ name, type, column: found[i] ?? type.fillers(rows) })),
			rows,
		);
	}

	read(data: Uint8Array): LogRecord {
		const input = new ByteReader(data);
		const { operation, idempotentKey, schemaVersion, layout, isCompressed } = readHead(input);
		const content = isCompressed ? decompress(input) : input;
		let block: Block;
		if (operation !== operations.insert) {
			const header = controlHeaders[operation];
			if (!header) throw new DbError("NOT_IMPLEMENTED", `Record with operation ${operation} is not supported yet`);
			block = readAllColumns(content, header);
		} else if (layout === SELF_CONTAINED) block = this.#pick(new NativeReader({ revision: TCP_REVISION }).read(content)!);
		else block = this.#readColumns(content, schemaVersion, layout === SOME_COLUMNS);
		return { operation, idempotentKey, schemaVersion, block };
	}

	#pick(block: Block): Block {
		if (!this.#wanted) return block;
		return new Block(
			this.#wanted.map(({ name, type }) => ({ name, type, column: block.find(name)?.column ?? type.defaults(block.rows) })),
			block.rows,
		);
	}

	#targetsOf(version: number, schema: Header): readonly (number | undefined)[] {
		let targets = this.#targets.get(version);
		if (targets) return targets;
		const wanted = this.#wanted;
		if (!wanted) targets = schema.map((_, position) => position);
		else {
			targets = schema.map(({ name, type }) => {
				const target = wanted.findIndex((column) => column.name === name);
				if (target < 0) return undefined;
				if (wanted[target]!.type.equals(type)) return target;
				const message = `Schema mismatch, requested: ${structureOf(wanted)}, got version(${version}): ${structureOf(schema)}`;
				throw new DbError("INCOMPATIBLE_SCHEMA", message);
			});
		}
		this.#targets.set(version, targets);
		return targets;
	}

	#readColumns(input: ByteReader, version: number, isPartial: boolean): Block {
		const schema = this.#schemaOf(version);
		const targets = this.#targetsOf(version, schema);
		const count = input.u16();
		const rows = input.u32();
		const positions = Array.from({ length: count }, (_, i) => (isPartial ? input.u16() : i));
		if (count > schema.length || positions.some((position) => position >= schema.length)) {
			const message = `Schema mismatch, a record has ${count} columns, but version(${version}) has: ${structureOf(schema)}`;
			throw new DbError("INCOMPATIBLE_SCHEMA", message);
		}
		const found = new Array<Column | undefined>((this.#wanted ?? schema).length);
		let missing = positions.filter((position) => targets[position] !== undefined).length;
		for (const position of positions) {
			if (missing === 0) break;
			const target = targets[position];
			const column = readColumn(input, schema[position]!.type, rows, target !== undefined);
			if (target === undefined) continue;
			found[target] = column;
			missing--;
		}
		return this.#blockOf(schema, found, rows);
	}
}

function readAllColumns(input: ByteReader, header: Header): Block {
	input.u16();
	const rows = input.u32();
	return new Block(
		header.map(({ name, type }) => ({ name, type, column: readColumn(input, type, rows, true)! })),
		rows,
	);
}
