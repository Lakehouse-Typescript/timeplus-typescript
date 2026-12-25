import type { ByteString } from "../../common/bstr.ts";
import { type ByteReader, ByteWriter } from "../../common/bytes.ts";

/** The descriptions in ORC files, which are messages of Protocol Buffers. Each is described by the fields that anybody needs. */

type Wire = "uint" | "sint" | "double" | "text" | "packed";

type Field<Name extends string> = readonly [
	number: number,
	name: Name,
	kind: Wire | (() => readonly Field<string>[]),
	/** `all` if the field can be there many times. */
	many?: "all",
];

export type Fields<T> = readonly Field<keyof T & string>[];

export interface IntegerStatistics {
	minimum?: bigint | number;
	maximum?: bigint | number;
	sum?: bigint | number;
}
export interface DoubleStatistics {
	minimum?: number;
	maximum?: number;
	sum?: number;
}
/** Of strings and decimals. */
export interface TextStatistics {
	minimum?: ByteString;
	maximum?: ByteString;
	sum?: ByteString;
	totalLength?: number;
}
export interface TimestampStatistics {
	minimumUtc?: number;
	maximumUtc?: number;
	minimumNanos?: number;
	maximumNanos?: number;
}
export interface CollectionStatistics {
	minChildren?: number;
	maxChildren?: number;
	totalChildren?: number;
}
export interface ColumnStatistics {
	numberOfValues?: number;
	integers?: IntegerStatistics;
	doubles?: DoubleStatistics;
	strings?: TextStatistics;
	booleans?: { count?: readonly number[] };
	decimals?: TextStatistics;
	dates?: IntegerStatistics;
	binaries?: { totalLength?: number };
	timestamps?: TimestampStatistics;
	hasNull?: number;
	collections?: CollectionStatistics;
}

const integerFields: Fields<IntegerStatistics> = [
	[1, "minimum", "sint"],
	[2, "maximum", "sint"],
	[3, "sum", "sint"],
];
const statisticsFields: Fields<ColumnStatistics> = [
	[1, "numberOfValues", "uint"],
	[2, "integers", () => integerFields],
	[
		3,
		"doubles",
		(): Fields<DoubleStatistics> => [
			[1, "minimum", "double"],
			[2, "maximum", "double"],
			[3, "sum", "double"],
		],
	],
	[
		4,
		"strings",
		(): Fields<TextStatistics> => [
			[1, "minimum", "text"],
			[2, "maximum", "text"],
			[3, "totalLength", "sint"],
		],
	],
	[5, "booleans", (): Fields<{ count?: readonly number[] }> => [[1, "count", "packed"]]],
	[
		6,
		"decimals",
		(): Fields<TextStatistics> => [
			[1, "minimum", "text"],
			[2, "maximum", "text"],
			[3, "sum", "text"],
		],
	],
	[7, "dates", () => integerFields],
	[8, "binaries", (): Fields<{ totalLength?: number }> => [[1, "totalLength", "sint"]]],
	[
		9,
		"timestamps",
		(): Fields<TimestampStatistics> => [
			[3, "minimumUtc", "sint"],
			[4, "maximumUtc", "sint"],
			[5, "minimumNanos", "uint"],
			[6, "maximumNanos", "uint"],
		],
	],
	[10, "hasNull", "uint"],
	[
		12,
		"collections",
		(): Fields<CollectionStatistics> => [
			[1, "minChildren", "uint"],
			[2, "maxChildren", "uint"],
			[3, "totalChildren", "uint"],
		],
	],
];

export interface RowIndexEntry {
	positions: readonly number[];
	statistics: ColumnStatistics;
}
export interface RowIndex {
	entry?: readonly RowIndexEntry[];
}
const rowIndexEntryFields: Fields<RowIndexEntry> = [
	[1, "positions", "packed"],
	[2, "statistics", () => statisticsFields],
];
export const rowIndexFields: Fields<RowIndex> = [[1, "entry", () => rowIndexEntryFields, "all"]];

export const streamKinds = { present: 0, data: 1, length: 2, dictionaryData: 3, secondary: 5, rowIndex: 6 } as const;
export type StreamKind = keyof typeof streamKinds;

export interface StreamInformation {
	kind?: number;
	column?: number;
	length?: number;
}
export interface ColumnEncoding {
	kind?: number;
	dictionarySize?: number;
}
export interface StripeFooter {
	streams?: readonly StreamInformation[];
	columns?: readonly ColumnEncoding[];
	writerTimezone?: ByteString;
}
const streamFields: Fields<StreamInformation> = [
	[1, "kind", "uint"],
	[2, "column", "uint"],
	[3, "length", "uint"],
];
const encodingFields: Fields<ColumnEncoding> = [
	[1, "kind", "uint"],
	[2, "dictionarySize", "uint"],
];
export const stripeFooterFields: Fields<StripeFooter> = [
	[1, "streams", () => streamFields, "all"],
	[2, "columns", () => encodingFields, "all"],
	[3, "writerTimezone", "text"],
];

export interface OrcTypeMessage {
	kind?: number;
	subtypes?: readonly number[];
	fieldNames?: readonly ByteString[];
	maximumLength?: number;
	precision?: number;
	scale?: number;
}
export interface StripeInformation {
	offset?: number;
	indexLength?: number;
	dataLength?: number;
	footerLength?: number;
	numberOfRows?: number;
}
export interface Footer {
	headerLength?: number;
	contentLength?: number;
	stripes?: readonly StripeInformation[];
	types?: readonly OrcTypeMessage[];
	numberOfRows?: number;
	statistics?: readonly ColumnStatistics[];
	rowIndexStride?: number;
	writer?: number;
	softwareVersion?: ByteString;
}
const typeFields: Fields<OrcTypeMessage> = [
	[1, "kind", "uint"],
	[2, "subtypes", "packed"],
	[3, "fieldNames", "text", "all"],
	[4, "maximumLength", "uint"],
	[5, "precision", "uint"],
	[6, "scale", "uint"],
];
const stripeFields: Fields<StripeInformation> = [
	[1, "offset", "uint"],
	[2, "indexLength", "uint"],
	[3, "dataLength", "uint"],
	[4, "footerLength", "uint"],
	[5, "numberOfRows", "uint"],
];
export const footerFields: Fields<Footer> = [
	[1, "headerLength", "uint"],
	[2, "contentLength", "uint"],
	[3, "stripes", () => stripeFields, "all"],
	[4, "types", () => typeFields, "all"],
	[6, "numberOfRows", "uint"],
	[7, "statistics", () => statisticsFields, "all"],
	[8, "rowIndexStride", "uint"],
	[9, "writer", "uint"],
	[12, "softwareVersion", "text"],
];

/** Statistics of all columns for each stripe. */
export interface Metadata {
	stripes?: readonly { columns: readonly ColumnStatistics[] }[];
}
export const metadataFields: Fields<Metadata> = [
	[1, "stripes", (): Fields<{ columns: readonly ColumnStatistics[] }> => [[1, "columns", () => statisticsFields, "all"]], "all"],
];

export interface PostScript {
	footerLength?: number;
	compression?: number;
	compressionBlockSize?: number;
	version?: readonly number[];
	metadataLength?: number;
	writerVersion?: number;
	magic?: ByteString;
}
export const postScriptFields: Fields<PostScript> = [
	[1, "footerLength", "uint"],
	[2, "compression", "uint"],
	[3, "compressionBlockSize", "uint"],
	[4, "version", "packed"],
	[5, "metadataLength", "uint"],
	[6, "writerVersion", "uint"],
	[8000, "magic", "text"],
];

type Kind = Field<string>[2];
type Message = Record<string, unknown>;

const zigZag = (value: bigint | number): bigint | number => {
	if (typeof value === "number") return value >= 0 ? value * 2 : -value * 2 - 1;
	return BigInt.asUintN(64, (value << 1n) ^ (value >> 63n));
};

const wireOf = (kind: Kind): number => (kind === "uint" || kind === "sint" ? 0 : kind === "double" ? 1 : 2);

function writeValue(output: ByteWriter, number: number, kind: Kind, value: unknown): void {
	output.varUInt(number * 8 + wireOf(kind));
	if (kind === "uint") output.varUInt(value as number);
	else if (kind === "sint") output.varUInt(zigZag(value as number | bigint));
	else if (kind === "double") output.raw(Float64Array.of(value as number));
	else if (kind === "text") output.string(value as ByteString);
	else {
		const inner = new ByteWriter(64);
		if (kind === "packed") for (const part of value as readonly number[]) inner.varUInt(part);
		else writeMessage(inner, value as Message, kind());
		output.varUInt(inner.length);
		output.append(inner.view());
	}
}

/** Writes the fields that a message has, by their numbers. */
export function writeMessage<T extends object>(output: ByteWriter, message: T, fields: Fields<T>): void {
	for (const [number, name, kind, many] of fields) {
		const value = (message as Message)[name];
		if (value === undefined) continue;
		if (many) for (const part of value as readonly unknown[]) writeValue(output, number, kind, part);
		else if (kind !== "packed" || (value as readonly number[]).length > 0) writeValue(output, number, kind, value);
	}
}

class MessageError extends Error {}

const unZigZag = (value: number): number => (value % 2 === 0 ? value / 2 : -(value + 1) / 2);

/** Reads what a file says about itself. Numbers beyond 2^53 lose precision: only wrong files have them. */
export function readMessage<T extends object>(input: ByteReader, fields: Fields<T>): T {
	const message: Message = {};
	while (input.position < input.end) {
		const tag = input.varUInt();
		const wire = tag % 8;
		const number = Math.floor(tag / 8);
		const field = fields.find((field) => field[0] === number);
		if (number === 0) throw new MessageError();
		let value: unknown;
		if (wire === 0) {
			const read = input.varUInt();
			value = field?.[2] === "sint" ? unZigZag(read) : read;
		} else if (wire === 1 || wire === 5) {
			const bytes = input.take(wire === 1 ? 8 : 4);
			if (wire === 1) value = new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
		} else if (wire === 2) {
			const size = input.varUInt();
			if (size > input.end - input.position) throw new MessageError();
			const start = input.position;
			const kind = field?.[2];
			if (kind === "text") value = input.text(size);
			else if (kind && wireOf(kind) === 2) {
				const outerEnd = input.end;
				input.end = start + size;
				if (kind === "packed") {
					const values = ((message[field![1]] as number[] | undefined) ?? []) as number[];
					while (input.position < input.end) values.push(input.varUInt());
					message[field![1]] = values;
				} else value = readMessage<Message>(input, (kind as () => Fields<Message>)());
				input.end = outerEnd;
			}
			input.position = start + size;
		} else throw new MessageError();
		if (!field || value === undefined) continue;
		const [, name, kind, many] = field;
		if (kind === "packed") {
			// Numbers that are not packed.
			if (wire === 0) ((message[name] ??= []) as unknown[]).push(value);
		} else if (wireOf(kind) !== wire) continue;
		else if (many) ((message[name] ??= []) as unknown[]).push(value);
		else message[name] = value;
	}
	return message as T;
}
