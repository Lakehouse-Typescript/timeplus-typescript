import { allocateVector, type Column, ColumnMap, ColumnNullable, ColumnVector, StringBuilder } from "../../../columns/index.ts";
import type { NameAndType } from "../../../common/block.ts";
import { bytesToString } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import { type MessageRange, type Messages, readHeaders } from "../../../connectors/kafka/records.ts";
import { type DataType, type FixedStringType, isMap, isNullable, parseType, types } from "../../../types/index.ts";

/** Columns that say something about a message besides its content. */

export const messageKey = "_tp_message_key";
export const messageHeaders = "_tp_message_headers";
export const messageTime = "_tp_time";
const time = parseType("datetime64(3, 'UTC')");

export const messageFacts: readonly NameAndType[] = [
	{ name: "_tp_append_time", type: time },
	{ name: messageTime, type: time },
	{ name: "_tp_process_time", type: time },
	{ name: "_tp_shard", type: types.int32 },
	{ name: "_tp_sn", type: types.int64 },
	{ name: messageKey, type: types.string },
	{ name: messageHeaders, type: parseType("map(string, string)") },
];

/** Some messages in a row, which may come from several batches. */
export class MessageList {
	readonly ranges: readonly MessageRange[];
	readonly count: number;
	readonly partition: number;

	constructor(ranges: readonly MessageRange[], partition: number) {
		this.ranges = ranges;
		this.count = ranges.reduce((sum, { start, end }) => sum + end - start, 0);
		this.partition = partition;
	}

	/** Calls something with the batch of each message and its place there, and its place in this list. */
	each(visit: (messages: Messages, row: number, index: number) => void): void {
		let index = 0;
		for (const { messages, start, end } of this.ranges) for (let row = start; row < end; row++) visit(messages, row, index++);
	}

	/** What is in the messages. */
	get payloads(): Uint8Array[] {
		const found: Uint8Array[] = new Array(this.count);
		this.each(({ bytes, values }, row, i) => {
			found[i] = bytes.subarray(Math.max(0, values[2 * row]!), Math.max(0, values[2 * row + 1]!));
		});
		return found;
	}

	at(index: number): readonly [messages: Messages, row: number] {
		let rest = index;
		for (const { messages, start, end } of this.ranges) {
			if (rest < end - start) return [messages, start + rest];
			rest -= end - start;
		}
		throw new RangeError(`There is no message ${index}`);
	}
}

/** Makes a column with a value for each message. */
export type FactColumn = (list: MessageList) => Column;

function wholeNumbers(list: MessageList, valueOf: (messages: Messages, row: number) => number): Column {
	const data = new BigInt64Array(list.count);
	const words = new Int32Array(data.buffer);
	list.each((messages, row, i) => {
		const value = valueOf(messages, row);
		words[2 * i] = value;
		words[2 * i + 1] = Math.floor(value / 2 ** 32);
	});
	return new ColumnVector("i64", data);
}

/** Puts texts in a column of any type for texts. */
function textColumn(type: DataType, texts: StringBuilder): Column {
	const column = texts.finish();
	if (type.id === "string") return column;
	const builder = type.defaults(0).builder(column.size);
	for (let i = 0; i < column.size; i++) builder.append(column.get(i));
	return builder.finish();
}

function headersColumn(type: DataType): FactColumn {
	if (!isMap(type)) throw new DbError("ILLEGAL_COLUMN", "`_tp_message_headers` column must have type of map(string, string)");
	const { key, value } = type;
	/** The client takes headers as texts that end with a zero. */
	const append = (texts: StringBuilder, bytes: Uint8Array): void => {
		const end = bytes.indexOf(0);
		texts.appendBytes(bytes, 0, end < 0 ? bytes.length : end);
	};
	return (list) => {
		const offsets = new Uint32Array(list.count + 1);
		const names = new StringBuilder(list.count);
		const values = new StringBuilder(list.count);
		list.each((messages, row, i) => {
			for (const header of readHeaders(messages, row)) {
				append(names, header.name);
				if (header.value) append(values, header.value);
				else values.append("null");
			}
			offsets[i + 1] = names.size;
		});
		return ColumnMap.from(offsets, textColumn(key, names), textColumn(value, values));
	};
}

/** Numbers stand in keys with the highest byte first. */
function numberKeys(type: DataType): FactColumn {
	const { kind } = type.defaults(0) as ColumnVector;
	const size = allocateVector(kind, 1).byteLength;
	return (list) => {
		const data = allocateVector(kind, list.count);
		const out = new Uint8Array(data.buffer);
		list.each(({ bytes, keys }, row, i) => {
			const start = keys[2 * row]!;
			if (keys[2 * row + 1]! <= start) return;
			for (let byte = 0; byte < size; byte++) out[(i + 1) * size - 1 - byte] = bytes[start + byte]!;
		});
		return new ColumnVector(kind, data);
	};
}

const isText = (type: DataType): boolean => type.id === "string" || type.id === "fixed_string";

/** Turns the bytes of a key into a text. */
export type KeyDecoder = (key: Uint8Array) => string;

function keyColumn(type: DataType, decode?: KeyDecoder): FactColumn {
	if (isNullable(type)) {
		const own = keyColumn(type.nested, decode);
		return (list) => {
			const nulls = new Uint8Array(list.count);
			list.each(({ keys }, row, i) => {
				nulls[i] = keys[2 * row + 1]! <= keys[2 * row]! ? 1 : 0;
			});
			return new ColumnNullable(own(list), nulls);
		};
	}
	if (!isText(type)) return numberKeys(type);
	return (list) => {
		const texts = new StringBuilder(list.count);
		list.each(({ bytes, keys }, row) => {
			const [start, end] = [keys[2 * row]!, keys[2 * row + 1]!];
			if (end <= start) texts.appendDefault();
			else if (decode) texts.append(decode(bytes.subarray(start, end)));
			else texts.appendBytes(bytes, start, end);
		});
		return textColumn(type, texts);
	};
}

/** Throws if a message has a key that a column of this type cannot hold; nothing if any key will do. */
export function keyCheck(type: DataType, decode?: KeyDecoder): ((list: MessageList, message: number) => void) | undefined {
	const plain = isNullable(type) ? type.nested : type;
	if (plain.id === "string" && !decode) return undefined;
	const size = isText(plain) ? 0 : allocateVector((plain.defaults(0) as ColumnVector).kind, 1).byteLength;
	const mostBytes = plain.id === "fixed_string" ? (plain as FixedStringType).width : Number.POSITIVE_INFINITY;
	return (list, message) => {
		const [{ bytes, keys }, row] = list.at(message);
		const key = bytes.subarray(Math.max(0, keys[2 * row]!), Math.max(0, keys[2 * row + 1]!));
		if (key.length === 0) return;
		const text = decode?.(key);
		if ((text ?? key).length > mostBytes) {
			throw new DbError("TOO_LARGE_STRING_SIZE", `Too large string '${text ?? bytesToString(key)}' for fixed_string column`);
		}
		if (key.length < size) {
			throw new DbError("CANNOT_READ_ALL_DATA", `Cannot read all data. Bytes read: ${key.length}. Bytes expected: ${size}.`);
		}
	};
}

/** How to make a column about messages, or nothing if there is none of the name. */
export function factColumn(name: string, type: DataType, decodeKey?: KeyDecoder): FactColumn | undefined {
	switch (name) {
		case messageKey:
			return keyColumn(type, decodeKey);
		case messageHeaders:
			return headersColumn(type);
		case messageTime:
			return (list) => wholeNumbers(list, ({ times, timeKind }, row) => (timeKind === "none" ? 0 : times[row]!));
		case "_tp_append_time":
			return (list) => wholeNumbers(list, ({ times, timeKind }, row) => (timeKind === "append" ? times[row]! : 0));
		case "_tp_process_time":
			return (list) => wholeNumbers(list, () => Date.now());
		case "_tp_shard":
			return ({ count, partition }) => new ColumnVector("i32", new Int32Array(count).fill(partition));
		case "_tp_sn":
			return (list) => wholeNumbers(list, ({ offsets }, row) => offsets[row]!);
		default:
			return undefined;
	}
}
