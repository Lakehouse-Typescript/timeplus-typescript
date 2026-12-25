import {
	type ArrayBuilder,
	type Column,
	type ColumnBuilder,
	NullableBuilder,
	type StringBuilder,
	type VectorBuilder,
	type WideBuilder,
} from "../../../columns/index.ts";
import type { Header } from "../../../common/block.ts";
import { stringToBytes } from "../../../common/bstr.ts";
import { epochIndex } from "../../../common/days.ts";
import { DbError } from "../../../common/errors.ts";
import { TimeZone } from "../../../common/time-zone.ts";
import { BsonCursor, binaryKindName, binaryKinds, kindName, kinds } from "../../../connectors/mongodb/bson.ts";
import type { Documents, FindOptions, MongoClient } from "../../../connectors/mongodb/client.ts";
import { Chunk } from "../../../processors/chunk.ts";
import { type Next, Operator } from "../../../processors/operator.ts";
import { type ArrayType, type DataType, isArray, isNullable } from "../../../types/index.ts";
import { mongoFailure } from "./failure.ts";
import { TextMaker } from "./text.ts";

/** Puts the value that a cursor stands on, which is not null, into a column. */
type Reader = (cursor: BsonCursor, output: ColumnBuilder) => void;

const highest = 2 ** 63;

/** A whole number of 32 bits in the way of the processor: what does not fit gives the lowest number. */
function toInt32(value: number): number {
	const whole = Math.trunc(value);
	return whole >= -2147483648 && whole <= 2147483647 ? whole : -2147483648;
}

const isWhole64 = (value: number): boolean => value >= -highest && value < highest;

/** Numbers and flags fit into each other as in C++. */
function numberReader(id: string, column: string): Reader {
	const mismatch = ({ kind }: BsonCursor): DbError =>
		new DbError("TYPE_MISMATCH", `Type mismatch, ${kindName(kind)} cannot be converted to number for column ${column}.`);
	const isNumber = ({ kind }: BsonCursor): boolean => kind === kinds.int32 || kind === kinds.double || kind === kinds.bool;
	switch (id) {
		case "float32":
		case "float64":
			return (cursor, output) => {
				if (!isNumber(cursor) && cursor.kind !== kinds.int64) throw mismatch(cursor);
				output.append(cursor.number);
			};
		case "int128":
		case "uint128":
		case "int256":
		case "uint256":
			return (cursor, output) => {
				let value: bigint;
				if (cursor.kind === kinds.int64) value = cursor.view.getBigInt64(cursor.start, true);
				else if (!isNumber(cursor)) throw mismatch(cursor);
				else value = Number.isFinite(cursor.number) ? BigInt(Math.trunc(cursor.number)) : BigInt(highest);
				(output as WideBuilder).append(value);
			};
	}
	const isWide = id === "int64" || id === "uint64";
	const isUnsigned32 = id === "uint32";
	const most = id === "uint64" ? 2 * highest : highest;
	return (cursor, output) => {
		const { kind, view, start } = cursor;
		const builder = output as VectorBuilder;
		if (kind === kinds.int64) {
			const low = view.getInt32(start, true);
			if (isWide) builder.appendWords(low, view.getInt32(start + 4, true));
			else builder.append(low);
		} else if (kind === kinds.double) {
			const value = Math.trunc(cursor.number);
			if (isWide) {
				if (value >= -highest && value < most) builder.appendInteger(value);
				else builder.appendWords(0, -2147483648);
			} else if (isUnsigned32) builder.append(isWhole64(value) ? value : 0);
			else builder.append(toInt32(value));
		} else if (isNumber(cursor)) builder.appendInteger(cursor.number);
		else throw mismatch(cursor);
	};
}

/** Knows what the messages of errors need. */
interface Place {
	readonly column: string;
	readonly inArray: boolean;
	readonly zone: TimeZone;
	readonly texts: TextMaker;
}

function valueReader(type: DataType, place: Place): Reader {
	const { column, inArray, zone, texts } = place;
	const end = inArray ? "." : "";
	const expect = (kind: number, cursor: BsonCursor, what: string): void => {
		if (cursor.kind === kind) return;
		throw new DbError("TYPE_MISMATCH", `Type mismatch, expected ${what}, got ${kindName(cursor.kind)} for column ${column}${end}`);
	};
	const timeOf = (cursor: BsonCursor): number => {
		expect(kinds.date, cursor, "date");
		return cursor.number;
	};
	switch (type.id) {
		case "bool":
		case "uint8":
		case "int8":
		case "uint16":
		case "int16":
		case "uint32":
		case "int32":
		case "uint64":
		case "int64":
		case "uint128":
		case "int128":
		case "uint256":
		case "int256":
		case "float32":
		case "float64":
			return numberReader(type.id, column);
		case "date":
		case "date32":
			return (cursor, output) => output.append(zone.dayAt(Math.trunc(timeOf(cursor) / 1000)) - epochIndex);
		case "datetime":
			return (cursor, output) => output.append(Math.trunc(timeOf(cursor) / 1000));
		case "datetime64": {
			const { scale } = type as DataType & { readonly scale: number };
			const [factor, divisor] = scale >= 3 ? [10n ** BigInt(scale - 3), 1n] : [1n, 10n ** BigInt(3 - scale)];
			return (cursor, output) => {
				expect(kinds.date, cursor, "date");
				const { view, start } = cursor;
				if (scale === 3) {
					(output as VectorBuilder).appendWords(view.getInt32(start, true), view.getInt32(start + 4, true));
					return;
				}
				const time = view.getBigInt64(start, true);
				output.append(divisor === 1n ? time * factor : (time - (((time % divisor) + divisor) % divisor)) / divisor);
			};
		}
		case "uuid":
			return (cursor, output) => {
				expect(kinds.binary, cursor, "uuid(binary subtype 4)");
				const { bytes, view, start } = cursor;
				const kind = bytes[start + 4]!;
				if (kind !== binaryKinds.uuid || cursor.end - start !== 21) {
					const size = inArray ? " with size" : "";
					throw new DbError(
						"TYPE_MISMATCH",
						`Binary of type ${binaryKindName(kind)}${size} cannot be parsed to UUID for column ${column}${end}`,
					);
				}
				output.append(view.getBigUint64(start + 5) | (view.getBigUint64(start + 13) << 64n));
			};
		case "string":
			return (cursor, output) => {
				const { kind, bytes, start } = cursor;
				const builder = output as StringBuilder;
				if (kind === kinds.string) builder.appendBytes(bytes, start + 4, cursor.end - 1);
				else if (kind === kinds.binary) builder.appendBytes(bytes, start + 5, cursor.end);
				else {
					texts.write(cursor);
					builder.appendBytes(texts.output.bytes, 0, texts.output.length);
				}
			};
	}
	if (inArray) {
		return () => {
			throw new DbError("NOT_IMPLEMENTED", `Array ${column} has unsupported nested type ${type.name}.`);
		};
	}
	if (isArray(type)) {
		const read = arrayReader(type, place);
		return (cursor, output) => {
			expect(kinds.array, cursor, "array");
			read(cursor, output);
		};
	}
	return () => {
		throw new DbError("NOT_IMPLEMENTED", `Column ${column} has unsupported type ${type.name}`);
	};
}

function arrayReader({ nested }: ArrayType, place: Place): Reader {
	const isDeep = isArray(nested);
	const read = isDeep ? arrayReader(nested, place) : valueReader(isNullable(nested) ? nested.nested : nested, { ...place, inArray: true });
	const inner = new BsonCursor();
	return ({ bytes, view, start }, output) => {
		const builder = output as ArrayBuilder;
		const { data } = builder;
		inner.open(bytes, view, start);
		while (inner.next()) {
			if (isDeep && inner.kind !== kinds.array) {
				throw new DbError("TYPE_MISMATCH", `Array ${place.column} have less dimensions then defined in the schema.`);
			}
			if (inner.kind === kinds.null) data.appendDefault();
			else append(read, inner, data);
		}
		builder.commit();
	};
}

function append(read: Reader, cursor: BsonCursor, output: ColumnBuilder): void {
	if (output instanceof NullableBuilder) {
		read(cursor, output.nested);
		output.commit(false);
	} else read(cursor, output);
}

/** Makes columns of documents. */
export class DocumentReader {
	readonly #header: Header;
	readonly #names: readonly Uint8Array[];
	readonly #readers: readonly Reader[];
	/** What a document gives that does not have a value. */
	readonly #defaults: readonly Column[];
	readonly #cursor = new BsonCursor();
	/** The kind of each value in a document, where it begins and where it ends. The kind is 0 if there is none. */
	readonly #places: Int32Array;
	#builders: ColumnBuilder[];
	rows = 0;

	constructor(header: Header, zone: TimeZone) {
		this.#header = header;
		this.#names = header.map(({ name }) => stringToBytes(name));
		const texts = new TextMaker(zone);
		this.#readers = header.map(({ name, type }) =>
			valueReader(isNullable(type) ? type.nested : type, { column: name, inArray: false, zone, texts }),
		);
		this.#defaults = header.map(({ type }) => type.defaults(1));
		this.#places = new Int32Array(header.length * 3);
		this.#builders = this.#begin();
	}

	#begin(): ColumnBuilder[] {
		return this.#header.map(({ type }) => type.builder());
	}

	/** The column of the value that the cursor stands on, or -1. Documents mostly have their values in the same order. */
	#find({ bytes, nameStart, nameEnd }: BsonCursor, expected: number): number {
		const names = this.#names;
		for (let i = 0; i < names.length; i++) {
			const index = (expected + i) % names.length;
			const name = names[index]!;
			if (name.length !== nameEnd - nameStart) continue;
			let at = 0;
			while (at < name.length && name[at] === bytes[nameStart + at]) at++;
			if (at === name.length) return index;
		}
		return -1;
	}

	/** Reads a document as the next row. */
	read({ bytes, view }: Documents, start: number): void {
		const places = this.#places.fill(0);
		const cursor = this.#cursor.open(bytes, view, start);
		const count = this.#names.length;
		let expected = 0;
		let missing = count;
		while (missing > 0 && cursor.next()) {
			const index = this.#find(cursor, expected);
			if (index < 0 || places[3 * index] !== 0) continue;
			places[3 * index] = cursor.kind;
			places[3 * index + 1] = cursor.start;
			places[3 * index + 2] = cursor.end;
			expected = index + 1;
			missing--;
		}
		for (let index = 0; index < count; index++) {
			const kind = places[3 * index]!;
			const output = this.#builders[index]!;
			if (kind === 0 || kind === kinds.null) output.appendFrom(this.#defaults[index]!, 0);
			else {
				cursor.kind = kind;
				cursor.start = places[3 * index + 1]!;
				cursor.end = places[3 * index + 2]!;
				append(this.#readers[index]!, cursor, output);
			}
		}
		this.rows++;
	}

	/** All rows since the last call. */
	take(): Chunk {
		const chunk = new Chunk(
			this.#builders.map((builder) => builder.finish()),
			this.rows,
		);
		this.#builders = this.#begin();
		this.rows = 0;
		return chunk;
	}
}

export interface MongoSourceOptions {
	readonly header: Header;
	readonly find: FindOptions;
	/** Rows of a chunk. */
	readonly maxRows: number;
	/** Dates are days of this time zone. */
	readonly timeZone: string;
}

/** Reads the documents of a collection. */
export class MongoSource extends Operator {
	readonly name = "MongoDB";
	readonly #open: () => MongoClient;
	readonly #options: MongoSourceOptions;
	readonly #rows: DocumentReader;
	#client: MongoClient | undefined;
	#batches: AsyncGenerator<Documents, void, undefined> | undefined;
	#batch: Documents | undefined;
	/** Of the next document in the batch. */
	#at = 0;
	#isOver = false;

	constructor(open: () => MongoClient, options: MongoSourceOptions) {
		super(options.header);
		this.#open = open;
		this.#options = options;
		this.#rows = new DocumentReader(options.header, TimeZone.get(options.timeZone));
	}

	next(): Next {
		return this.#isOver ? undefined : this.#next();
	}

	async #next(): Promise<Chunk | undefined> {
		const rows = this.#rows;
		try {
			this.#client ??= this.#open();
			this.#batches ??= this.#client.find(this.#options.find);
			while (rows.rows < this.#options.maxRows) {
				if (!this.#batch || this.#at === this.#batch.starts.length) {
					const { value } = await this.#batches.next();
					this.#at = 0;
					this.#batch = value ?? undefined;
					if (!this.#batch || this.#isOver) {
						this.close();
						break;
					}
				}
				const { starts } = this.#batch;
				const end = Math.min(starts.length, this.#at + this.#options.maxRows - rows.rows);
				while (this.#at < end) rows.read(this.#batch, starts[this.#at++]!);
			}
			return rows.rows > 0 ? rows.take() : undefined;
		} catch (error) {
			this.close();
			throw mongoFailure(error, "query_exception");
		}
	}

	override close(): void {
		if (!this.#isOver) {
			this.#isOver = true;
			// The rest has to be given back first.
			const work = async (): Promise<void> => {
				await this.#batches?.return();
				await this.#client?.close();
			};
			work().catch(() => {});
		}
		super.close();
	}
}
