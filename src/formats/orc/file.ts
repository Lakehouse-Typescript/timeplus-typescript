import type { ByteString } from "../../common/bstr.ts";
import { ByteReader } from "../../common/bytes.ts";
import { ArrowError, libraryError } from "../arrow/errors.ts";
import { type ArrowField, type ArrowType, arrow, arrowField } from "../arrow/types.ts";
import { codecs, type OrcCodec, parseError, unpackStream } from "./blocks.ts";
import {
	type Fields,
	type Footer,
	footerFields,
	type OrcTypeMessage,
	postScriptFields,
	readMessage,
	type StripeFooter,
	type StripeInformation,
	stripeFooterFields,
} from "./messages.ts";

/** The kinds of types, by their numbers. */
export const typeKinds = [
	"boolean",
	"byte",
	"short",
	"int",
	"long",
	"float",
	"double",
	"string",
	"binary",
	"timestamp",
	"list",
	"map",
	"struct",
	"union",
	"decimal",
	"date",
	"varchar",
	"char",
	"timestamp_instant",
] as const;
export type OrcKind = (typeof typeKinds)[number];

/** A column of a file, or a part of one. */
export interface OrcColumn {
	/** Its number in the file, with which its streams are marked. */
	readonly id: number;
	readonly kind: OrcKind;
	readonly type: ArrowType;
	readonly fields: readonly ArrowField[];
	readonly children: readonly OrcColumn[];
	readonly precision: number;
	readonly scale: number;
}

export interface OrcFile {
	readonly bytes: Uint8Array;
	readonly codec: OrcCodec;
	readonly blockSize: number;
	readonly stripes: readonly StripeInformation[];
	readonly typeCount: number;
	/** The columns of the table. */
	readonly root: OrcColumn;
	/** Decimals of up to 18 digits are kept as other integers are; only files of a version that was never finished do so. */
	readonly hasShortDecimals: boolean;
}

const typeError = (text: string): ArrowError => new ArrowError("Type error", text);
const notImplemented = (text: string): ArrowError => new ArrowError("NotImplemented", text);

function parse<T extends object>(bytes: Uint8Array, fields: Fields<T>, text: string): T {
	try {
		return readMessage(new ByteReader(bytes), fields);
	} catch {
		throw parseError(text);
	}
}

/** Statistics are of no use for those who read whole files. */
const wantedOfFooter = footerFields.filter(([number]) => number !== 7);

/** How many bytes at the end of a file are looked at first. */
const TAIL_GUESS = 16 * 1024;

export function openOrc(bytes: Uint8Array): OrcFile {
	const { length } = bytes;
	if (length < 4) throw parseError("File size too small");
	const size = bytes[length - 1]!;
	const isMagicAt = (at: number): boolean => bytes[at] === 0x4f && bytes[at + 1] === 0x52 && bytes[at + 2] === 0x43;
	if (size < 3) throw parseError("Invalid ORC postscript length");
	if (!isMagicAt(length - 4) && !isMagicAt(0)) throw parseError("Not an ORC file");
	if (Math.min(length, TAIL_GUESS) < 1 + size) throw parseError(`Invalid ORC postscript length: ${size}, file length = ${length}`);
	const tail = parse(bytes.subarray(length - 1 - size, length - 1), postScriptFields, "Failed to parse the postscript from ArrowInputFile");
	const footerSize = tail.footerLength ?? 0;
	const tailSize = 1 + size + footerSize;
	if (tailSize >= length) throw parseError(`Invalid ORC tailSize=${tailSize}, fileLength=${length}`);
	const codec = codecs[tail.compression ?? 0];
	if (!codec) throw parseError("Unknown compression type");
	const blockSize = tail.compressionBlockSize ?? 256 * 1024;
	const footer: Footer = parse(
		unpackStream(bytes.subarray(length - tailSize, length - 1 - size), codec, blockSize),
		wantedOfFooter,
		"Failed to parse the footer from ArrowInputFile",
	);
	const types = footer.types ?? [];
	checkTypes(types);
	const [major, minor] = tail.version ?? [];
	return {
		bytes,
		codec,
		blockSize,
		stripes: footer.stripes ?? [],
		typeCount: types.length,
		root: readTypes(types),
		hasShortDecimals: major === 1 && minor === 9999,
	};
}

function checkTypes(types: readonly OrcTypeMessage[]): void {
	const corrupt = (text: string) => parseError(`Footer is corrupt: ${text}`);
	if (types.length === 0) throw corrupt("no types found");
	for (const [i, { kind = 0, subtypes = [], fieldNames = [] }] of types.entries()) {
		if (typeKinds[kind] === "struct" && subtypes.length !== fieldNames.length) {
			throw corrupt(`STRUCT type ${i} has ${subtypes.length} subTypes, but has ${fieldNames.length} fieldNames`);
		}
		for (const [j, subtype] of subtypes.entries()) {
			if (subtype <= i) throw corrupt(`malformed link from type ${i} to ${subtype}`);
			if (subtype >= types.length) throw corrupt(`types(${subtype}) not exists`);
			const before = subtypes[j - 1];
			if (before === undefined || before < subtype) continue;
			throw corrupt(`subType(${j - 1}) >= subType(${j}) in types(${i}). (${before} >= ${subtype})`);
		}
	}
}

/** The names that the ORC library has for types, for messages. */
const instantName = "timestamp with local time zone";

function readTypes(types: readonly OrcTypeMessage[]): OrcColumn {
	let count = 0;
	const read = (message: OrcTypeMessage): OrcColumn => {
		const id = count++;
		if (id >= types.length) throw parseError("Footer is corrupt: types are used more than once");
		const { subtypes = [], fieldNames = [], maximumLength = 0, precision = 0, scale = 0 } = message;
		const kind = typeKinds[message.kind ?? 0];
		if (!kind) throw notImplemented("Unknown type kind");
		if (kind === "list" && subtypes.length !== 1) throw parseError("Illegal LIST type that doesn't contain one subtype");
		if (kind === "map" && subtypes.length !== 2) throw parseError("Illegal MAP type that doesn't contain two subtypes");
		if (kind === "union" && subtypes.length === 0) throw parseError("Illegal UNION type that doesn't contain any subtypes");
		const hasParts = kind === "list" || kind === "map" || kind === "union" || kind === "struct";
		const children = hasParts ? subtypes.map((subtype) => read(types[subtype]!)) : [];
		const fields = children.map(({ type }, i) => arrowField(nameOf(kind, fieldNames, i), type, true));
		return { id, kind, fields, children, precision, scale, type: toArrow(kind, fields, maximumLength, precision, scale) };
	};
	return read(types[0]!);
}

function nameOf(kind: OrcKind, names: readonly ByteString[], place: number): string {
	if (kind === "struct") return names[place]!;
	if (kind === "list") return "item";
	return kind === "map" ? (place === 0 ? "key" : "value") : `_union_${place}`;
}

function toArrow(kind: OrcKind, fields: readonly ArrowField[], length: number, precision: number, scale: number): ArrowType {
	switch (kind) {
		case "boolean":
			return arrow.bool;
		case "byte":
			return arrow.int8;
		case "short":
			return arrow.int16;
		case "int":
			return arrow.int32;
		case "long":
			return arrow.int64;
		case "float":
			return arrow.float;
		case "double":
			return arrow.double;
		case "string":
		case "varchar":
			return arrow.utf8;
		case "binary":
			return arrow.binary;
		case "char":
			return arrow.fixedBinary(length);
		case "timestamp":
			return arrow.timestamp("ns");
		case "date":
			return arrow.date32;
		case "decimal":
			// Hive had decimals without a precision once.
			return precision === 0 ? arrow.decimal(38, 6) : arrow.decimal(precision, scale);
		case "list":
			return arrow.list(fields[0]!);
		case "map": {
			const [key, value] = fields;
			return arrow.map(arrowField("entries", arrow.struct([{ ...key!, nullable: false }, value!]), false));
		}
		case "struct":
			return arrow.struct(fields);
		case "union":
			return { id: "sparse_union", fields, codes: fields.map((_, i) => i) };
		default:
			return arrow.null;
	}
}

/** The columns of the table; throws for types that Arrow has no counterpart for. */
export function columnsOf({ root }: OrcFile): readonly ArrowField[] {
	if (root.kind !== "struct") throw notImplemented("Only ORC files with a top-level struct can be handled");
	const check = ({ kind, children, precision }: OrcColumn): void => {
		if (kind === "timestamp_instant") throw typeError(`Unknown Orc type kind: ${instantName}`);
		if (kind === "decimal" && precision > 38)
			throw libraryError("std::logic_error", `Decimal precision out of range [1, 38]: ${precision}`);
		children.forEach(check);
	};
	check(root);
	return root.fields;
}

/** Reads what a stripe says about its streams. */
export function stripeFooter(file: OrcFile, stripe: number): StripeFooter {
	const { bytes, codec, blockSize, typeCount } = file;
	const { offset = 0, indexLength = 0, dataLength = 0, footerLength = 0 } = file.stripes[stripe]!;
	const start = offset + indexLength + dataLength;
	if (start + footerLength >= bytes.length) {
		throw parseError(
			`Malformed StripeInformation at stripe index ${stripe}: fileLength=${bytes.length}, StripeInfo=(offset=${offset}, indexLength=${indexLength}, dataLength=${dataLength}, footerLength=${footerLength})`,
		);
	}
	const name = codec === "none" ? "" : `${codec}(`;
	const footer = parse(
		unpackStream(bytes.subarray(start, start + footerLength), codec, blockSize),
		stripeFooterFields,
		`bad StripeFooter from ${name}ArrowInputFile from ${start} for ${footerLength}${name ? ")" : ""}`,
	);
	const actual = footer.columns?.length ?? 0;
	if (actual !== typeCount) {
		throw parseError(`bad number of ColumnEncodings in StripeFooter: expected=${typeCount}, actual=${actual}`);
	}
	return footer;
}
