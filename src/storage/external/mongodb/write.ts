import type { Column, ColumnArray, ColumnNullable, ColumnString, ColumnTuple, ColumnVector, ColumnWide } from "../../../columns/index.ts";
import type { Header } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import { BsonWriter, binaryKinds, kinds, writeNewId } from "../../../connectors/mongodb/bson.ts";
import type { MongoClient } from "../../../connectors/mongodb/client.ts";
import { libraryError } from "../../../formats/arrow/errors.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import { type DataType, isArray, isNullable, isTuple } from "../../../types/index.ts";
import type { Sink } from "../../table.ts";
import { mongoFailure } from "./failure.ts";

/** Writes a value of a column with its name. Null columns are taken apart before. */
type ValueWriter = (output: BsonWriter, name: string, column: Column, row: number) => void;

/** The numbers that need no more than 32 bits. */
const writeInt32: ValueWriter = (output, name, column, row) => {
	output.name(kinds.int32, name);
	output.i32((column as ColumnVector).data[row] as number);
};

const writeWords: ValueWriter = (output, name, column, row) => {
	const { words } = column as ColumnVector;
	output.name(kinds.int64, name);
	output.words(words[2 * row]!, words[2 * row + 1]!);
};

/** Milliseconds since 1970. */
function writeTime(output: BsonWriter, name: string, time: number): void {
	output.name(kinds.date, name);
	output.words(time, Math.floor(time / 4294967296));
}

/** The bytes of an id that is given as 24 digits. */
export function oidBytes(text: string): Uint8Array {
	if (!/^[0-9a-f]{24}$/i.test(text)) throw libraryError("bsoncxx::v_noabi::exception", "could not parse Object ID string");
	return Uint8Array.from({ length: 12 }, (_, i) => Number.parseInt(text.slice(2 * i, 2 * i + 2), 16));
}

/** The writer for a type. Strings are ids if `isOid`. */
export function valueWriter(type: DataType, isOid: boolean): ValueWriter {
	switch (type.id) {
		case "string":
			if (isOid) {
				return (output, name, column, row) => {
					output.name(kinds.oid, name);
					output.append(oidBytes((column as ColumnString).get(row)));
				};
			}
			return (output, name, column, row) => {
				const { chars, offsets } = column as ColumnString;
				const [start, end] = [offsets[row]!, offsets[row + 1]!];
				output.name(kinds.string, name);
				output.i32(end - start + 1);
				output.appendRange(chars, start, end);
				output.u8(0);
			};
		case "bool":
			return (output, name, column, row) => {
				output.name(kinds.bool, name);
				output.u8((column as ColumnVector).data[row] === 0 ? 0 : 1);
			};
		case "uint8":
		case "uint16":
		case "int8":
		case "int16":
		case "int32":
			return writeInt32;
		case "uint32":
			return (output, name, column, row) => {
				output.name(kinds.int64, name);
				output.words((column as ColumnVector).data[row] as number, 0);
			};
		case "int64":
			return writeWords;
		case "uint64":
		case "float32":
		case "float64":
			return (output, name, column, row) => {
				output.name(kinds.double, name);
				output.f64(Number((column as ColumnVector).data[row]));
			};
		case "date":
		case "date32":
			return (output, name, column, row) => writeTime(output, name, ((column as ColumnVector).data[row] as number) * 86_400_000);
		case "datetime":
			return (output, name, column, row) => writeTime(output, name, ((column as ColumnVector).data[row] as number) * 1000);
		case "datetime64": {
			const ticks = 10 ** ((type as DataType & { readonly scale: number }).scale - 3);
			return (output, name, column, row) => writeTime(output, name, Math.floor(Number((column as ColumnVector).data[row]) / ticks));
		}
		case "uuid":
			return (output, name, column, row) => {
				const { data } = column as ColumnWide;
				output.name(kinds.binary, name);
				output.i32(16);
				output.u8(binaryKinds.uuid);
				for (const half of [data[2 * row]!, data[2 * row + 1]!])
					for (let shift = 56n; shift >= 0n; shift -= 8n) output.u8(Number((half >> shift) & 255n));
			};
	}
	if (type.id === "nothing") return (output, name) => output.name(kinds.null, name);
	if (isNullable(type)) {
		const write = valueWriter(type.nested, isOid);
		return (output, name, column, row) => {
			const { nested, nulls } = column as ColumnNullable;
			if (nulls[row] !== 0) output.name(kinds.null, name);
			else write(output, name, nested, row);
		};
	}
	if (isArray(type)) {
		const write = valueWriter(type.nested, isOid);
		return (output, name, column, row) => {
			const { data, offsets } = column as ColumnArray;
			const first = offsets[row]!;
			const end = offsets[row + 1]!;
			output.name(kinds.array, name);
			const place = output.open();
			for (let i = first; i < end; i++) write(output, String(i - first), data, i);
			output.close(place);
		};
	}
	if (isTuple(type)) {
		const writers = type.elements.map((element) => valueWriter(element, isOid));
		return (output, name, column, row) => {
			const { elements } = column as ColumnTuple;
			output.name(kinds.array, name);
			const place = output.open();
			writers.forEach((write, i) => {
				write(output, String(i), elements[i]!, row);
			});
			output.close(place);
		};
	}
	return () => {
		throw new DbError("NOT_IMPLEMENTED", `Fields with type '${type.name}' is not supported.`);
	};
}

export interface MongoSinkOptions {
	readonly header: Header;
	readonly collection: string;
	/** Names of columns that hold ids. */
	readonly oidColumns: ReadonlySet<string>;
}

/** Adds rows as documents, each chunk by itself. */
export class MongoSink implements Sink {
	readonly header: Header;
	readonly #open: () => MongoClient;
	readonly #collection: string;
	readonly #writers: readonly ValueWriter[];
	readonly #names: readonly string[];
	readonly #hasId: boolean;
	#client: MongoClient | undefined;

	constructor(open: () => MongoClient, { header, collection, oidColumns }: MongoSinkOptions) {
		this.header = header;
		this.#open = open;
		this.#collection = collection;
		this.#names = header.map(({ name }) => name);
		this.#writers = header.map(({ name, type }) => valueWriter(type, oidColumns.has(name)));
		this.#hasId = this.#names.includes("_id");
	}

	async write(chunk: Chunk): Promise<void> {
		if (chunk.rows === 0) return;
		const columns = chunk.columns.map((column) => column.full());
		const output = new BsonWriter(chunk.rows * 32 * (columns.length + 1));
		const starts: number[] = [];
		for (let row = 0; row < chunk.rows; row++) {
			starts.push(output.open());
			if (!this.#hasId) {
				output.name(kinds.oid, "_id");
				writeNewId(output);
			}
			for (let i = 0; i < columns.length; i++) this.#writers[i]!(output, this.#names[i]!, columns[i]!, row);
			output.close(starts[row]!);
		}
		starts.push(output.length);
		try {
			this.#client ??= this.#open();
			await this.#client.insert(this.#collection, { bytes: output.view(), starts });
		} catch (error) {
			throw mongoFailure(error, "bulk_write_exception");
		}
	}

	async finish(): Promise<void> {
		await this.#client?.close();
	}

	abort(): void {
		this.#client?.close().catch(() => {});
	}
}
