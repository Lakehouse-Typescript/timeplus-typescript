import { type Column, ColumnMap, ColumnNullable, ColumnVector, StringBuilder } from "../../columns/index.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { unorderedStrings } from "../../common/unordered.ts";
import { type DataType, type FixedStringType, isMap, isNullable, parseType, types } from "../../types/index.ts";
import type { ColumnsDescription } from "../columns.ts";

/** Columns that say something about a message besides its content. */

export const messageKey = "_tp_message_key";
export const messageHeaders = "_tp_message_headers";
export const messageTime = "_tp_time";
export const timeType = parseType("datetime64(3, 'UTC')");

export const messageFacts: readonly NameAndType[] = [
	{ name: "_tp_append_time", type: timeType },
	{ name: messageTime, type: timeType },
	{ name: "_tp_process_time", type: timeType },
	{ name: "_tp_shard", type: types.int32 },
	{ name: "_tp_sn", type: types.int64 },
	{ name: messageKey, type: types.string },
	{ name: messageHeaders, type: parseType("map(string, string)") },
];

/** What a query reads: which columns come from the content of messages, and which say something about them. */
export interface MessageColumns {
	readonly header: Header;
	/** Columns of {@link header} that are in the content; or another one, if there is none, to know the number of rows. */
	readonly content: Header;
	/** Names of all columns that are in the content. */
	readonly names: readonly string[];
	/** Columns that are not in the content. */
	readonly facts: readonly NameAndType[];
}

/** These say something about a message even if the stream itself has such a column. */
const specialColumns: ReadonlySet<string> = new Set([messageKey, messageHeaders, messageTime]);

export function messageColumns(header: Header, columns: ColumnsDescription, virtuals = messageFacts): MessageColumns {
	const virtualNames = new Set(virtuals.map(({ name }) => name));
	const isFact = ({ name }: NameAndType): boolean => specialColumns.has(name) || (virtualNames.has(name) && !columns.has(name));
	const facts = header.filter(isFact);
	const content = header.filter((column) => !isFact(column));
	if (content.length === 0) {
		const first = Array.from(columns).find(({ defaultKind }) => !defaultKind);
		if (!first) throw new DbError("LOGICAL_ERROR", "There is no column to read");
		content.push({ name: first.name, type: first.type });
	}
	const names = columns.physical.map(({ name }) => name).filter((name) => !specialColumns.has(name));
	return { header, content, names, facts };
}

const isText = ({ id }: DataType): boolean => id === "string" || id === "fixed_string";

/** Throws if a column cannot have the headers of messages. */
export function checkHeadersType(type: DataType): void {
	if (isMap(type) && isText(type.key) && isText(type.value)) return;
	throw new DbError("ILLEGAL_COLUMN", `\`${messageHeaders}\` column must have type of map(string, string)`);
}

/** True if a column of the stream says something about a message, which can then have one row only. */
export const hasMessageFacts = (columns: ColumnsDescription): boolean => [...specialColumns].some((name) => columns.has(name));

/** Throws if a stream has such columns, but a message shall have several rows. */
export function checkOneMessagePerRow(columns: ColumnsDescription, isOne: boolean | undefined): void {
	if (isOne !== false || !hasMessageFacts(columns)) return;
	const names = [messageTime, messageKey, messageHeaders].map((name) => `\`${name}\``).join(" / ");
	throw new DbError("INVALID_SETTING_VALUE", `\`one_message_per_row\` cannot be set to \`false\` when the ${names} column is defined`);
}

/** Puts texts in a column of any type for texts. */
export function textColumn(type: DataType, texts: StringBuilder): Column {
	const column = texts.finish();
	if (type.id === "string") return column;
	const builder = type.defaults(0).builder(column.size);
	for (let i = 0; i < column.size; i++) builder.append(column.get(i));
	return builder.finish();
}

/** A column with 8 bytes for each whole number. */
export function wholeNumbers(numbers: ArrayLike<number>): Column {
	const { length } = numbers;
	const data = new BigInt64Array(length);
	const words = new Int32Array(data.buffer);
	for (let i = 0; i < length; i++) {
		words[2 * i] = numbers[i]!;
		words[2 * i + 1] = Math.floor(numbers[i]! / 2 ** 32);
	}
	return new ColumnVector("i64", data);
}

/** Texts, of which empty ones are none if the column can say that. */
export function textFact(type: DataType, texts: readonly string[]): Column {
	if (isNullable(type)) {
		const nulls = Uint8Array.from(texts, (text) => (text === "" ? 1 : 0));
		return new ColumnNullable(textFact(type.nested, texts), nulls);
	}
	const builder = new StringBuilder(texts.length);
	for (const text of texts) builder.append(text);
	return textColumn(type, builder);
}

/** Throws if a text is too long for a column. */
export function checkText(type: DataType, text: string): void {
	const plain = isNullable(type) ? type.nested : type;
	if (plain.id !== "fixed_string" || text.length <= (plain as FixedStringType).width) return;
	throw new DbError("TOO_LARGE_STRING_SIZE", `Too large string '${text}' for fixed_string column`);
}

/** The headers of messages. */
export function headersFact(type: DataType, headers: readonly (readonly (readonly [name: string, value: string])[])[]): Column {
	if (!isMap(type)) throw new TypeError("Headers need a map");
	const offsets = new Uint32Array(headers.length + 1);
	const names = new StringBuilder(headers.length);
	const values = new StringBuilder(headers.length);
	for (const [i, own] of headers.entries()) {
		for (const [name, value] of own) {
			names.append(name);
			values.append(value);
		}
		offsets[i + 1] = names.size;
	}
	return ColumnMap.from(offsets, textColumn(type.key, names), textColumn(type.value, values));
}

/** The headers of each row of a map, as they stand there. */
export function headerLister(column: Column): (row: number) => (readonly [name: string, value: string])[] {
	const { offsets, keys, values } = column as ColumnMap;
	return (row) => {
		const start = offsets[row]!;
		return Array.from({ length: offsets[row + 1]! - start }, (_, i) => [keys.get(start + i) as string, values.get(start + i) as string]);
	};
}

/** The headers of each row of a map. If a name comes twice, the first one counts. */
export function headerReader(column: Column): (row: number) => (readonly [name: string, value: string])[] {
	const { offsets, keys, values } = column as ColumnMap;
	return (row) => {
		const found = new Map<string, string>();
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
			const name = keys.get(i) as string;
			if (!found.has(name)) found.set(name, values.get(i) as string);
		}
		if (found.size === 0) return [];
		return unorderedStrings([...found.keys()], offsets[row + 1]! - offsets[row]!).map((name) => [name, found.get(name)!]);
	};
}
