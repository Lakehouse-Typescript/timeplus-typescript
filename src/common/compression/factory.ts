import type { Expression, FunctionCall } from "../../parser/ast.ts";
import { formatNode } from "../../parser/format.ts";
import {
	type ArrayType,
	type DataType,
	type LowCardinalityType,
	type MapType,
	type NullableType,
	type TupleType,
	type VariantType,
	types,
} from "../../types/index.ts";
import { fail } from "../errors.ts";
import { type CodecFamily, type CompressionCodec, identifier, packBlock, packedBound, readBlockHeader, unpackBlock } from "./codec.ts";
import { delta } from "./delta.ts";
import { doubleDelta } from "./double-delta.ts";
import { aes128GcmSiv, aes256GcmSiv } from "./encrypted.ts";
import { lz4, lz4Codec, lz4High, none, zstd } from "./generic.ts";
import { gorilla } from "./gorilla.ts";
import { t64 } from "./t64.ts";

const MULTIPLE = 0x91;
/** Stands for the codec that the server uses for columns without one. */
const DEFAULT = "Default";

const families = [lz4, none, zstd, lz4High, delta, t64, doubleDelta, gorilla, aes128GcmSiv, aes256GcmSiv];
const familyByName = new Map(families.map((family) => [family.name, family]));
const codecByMethod = new Map<number, CompressionCodec>();
const familyByMethod = new Map<number, CodecFamily>(families.flatMap((family) => (family.method ? [[family.method, family]] : [])));

/** The codec of columns that name none, and of `Default`. */
export const defaultCodec: CompressionCodec = lz4Codec;

/** One codec after the other. The block of each one with its header is the data of the next. */
export function multipleCodec(codecs: readonly CompressionCodec[]): CompressionCodec {
	return {
		method: MULTIPLE,
		description: codecs.flatMap(({ description }) => description),
		compresses: codecs.some(({ compresses }) => compresses),
		generic: false,
		bound: (size) => 1 + codecs.length + codecs.reduce((bytes, codec) => packedBound(codec, bytes), size),
		compress(source, start, end, out, at) {
			out[at++] = codecs.length;
			for (const { method } of codecs) out[at++] = method;
			let data = source;
			for (const codec of codecs) {
				const packed = new Uint8Array(packedBound(codec, end - start));
				end = packBlock(codec, data, start, end, packed, 0);
				start = 0;
				data = packed;
			}
			out.set(data.subarray(start, end), at);
			return at + end - start;
		},
		decompress: decompressMultiple,
	};
}

/** The methods stand in front of the data, so the codecs do not matter. */
function decompressMultiple(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number, limit: number): void {
	const count = start < end ? source[start]! : 0;
	if (count === 0 || start + 1 + count > end) fail("CORRUPTED_DATA", "Wrong compression methods list");
	let data = source;
	let from = start + 1 + count;
	let to = end;
	for (let i = count; i > 0; i--) {
		const codec = codecOfMethod(source[start + i]!);
		if (to - from < 9) fail("CORRUPTED_DATA", "Wrong compression methods list");
		const { size } = readBlockHeader(data, from);
		if (i === 1) {
			if (size !== limit - at) {
				fail("CORRUPTED_DATA", `Wrong final decompressed size in codec Multiple, got ${size}, expected ${limit - at}`);
			}
			unpackBlock(codec, data, from, to, out, at, limit);
			return;
		}
		// A codec can make data larger, but not that much if the block is not damaged.
		if (size > 64 * (limit - at) + 4096) fail("CORRUPTED_DATA", "Wrong compression methods list");
		const unpacked = new Uint8Array(size);
		unpackBlock(codec, data, from, to, unpacked, 0, size);
		data = unpacked;
		from = 0;
		to = size;
	}
}

/** The codec that reads blocks with a method byte. */
export function codecOfMethod(method: number): CompressionCodec {
	let codec = codecByMethod.get(method);
	if (codec) return codec;
	if (method === MULTIPLE) codec = multipleCodec([]);
	else codec = familyByMethod.get(method)?.make(undefined, undefined) ?? fail("UNKNOWN_CODEC", `Unknown codec family code: ${method}`);
	codecByMethod.set(method, codec);
	return codec;
}

function makeCodec(name: string, args: readonly Expression[] | undefined, type: DataType | undefined): CompressionCodec {
	if (name === "Multiple") fail("UNKNOWN_CODEC", "Codec Multiple cannot be specified directly");
	const family = familyByName.get(name) ?? fail("UNKNOWN_CODEC", `Unknown codec family: ${name}`);
	return family.make(args, type);
}

/** Name and arguments of each part of `CODEC(…)`. */
function codecParts(codec: Expression): { name: string; args: readonly Expression[] | undefined }[] {
	if (codec.kind !== "function") {
		return fail("UNEXPECTED_AST_STRUCTURE", `Unexpected AST structure for compression codec: ${formatNode(codec)}`);
	}
	return codec.args.map((part) => {
		if (part.kind === "identifier") return { name: part.parts.join("."), args: undefined };
		if (part.kind === "function") return { name: part.name, args: part.args.length > 0 || part.emptyBrackets ? part.args : undefined };
		return fail("UNEXPECTED_AST_STRUCTURE", "Unexpected AST element for compression codec");
	});
}

export interface CodecOptions {
	/** Type of the values in the stream that is compressed. */
	readonly type?: DataType;
	/** What `Default` means; {@link defaultCodec} if it is not given. */
	readonly current?: CompressionCodec;
	/** Leave out the codecs for values of one size, for streams such as sizes of arrays. */
	readonly onlyGeneric?: boolean;
}

/** The codec for a `CODEC(…)` expression. */
export function codecOf(
	expression: Expression,
	{ type, current = defaultCodec, onlyGeneric = false }: CodecOptions = {},
): CompressionCodec {
	const codecs = codecParts(expression)
		.map(({ name, args }) => (name === DEFAULT ? current : makeCodec(name, args, type)))
		.filter(({ generic }) => generic || !onlyGeneric);
	return codecs.length === 0 ? none.make(undefined, undefined) : codecs.length === 1 ? codecs[0]! : multipleCodec(codecs);
}

/** A codec by its name in any case and its level, as settings give it: `network_compression_method` and `network_zstd_compression_level`. */
export function codecByName(name: string, level?: number): CompressionCodec {
	const args = level === undefined ? undefined : [{ kind: "literal", value: { type: "uint64", value: BigInt(level) } } as const];
	return makeCodec(name.toUpperCase(), args, undefined);
}

/** What is needed here of the type `json`. */
interface JsonLike {
	readonly typedPaths?: Iterable<readonly [path: string, type: DataType]>;
}

/**
 * The types of the streams of a type that a codec such as `Delta` is used for; the others, such as sizes of arrays, have a generic one. A type can
 * be unknown until there is data.
 */
function* streamTypes(type: DataType): Generator<DataType | undefined> {
	switch (type.id) {
		case "array":
			return yield* streamTypes((type as ArrayType).nested);
		case "nullable":
			return yield* streamTypes((type as NullableType).nested);
		case "low_cardinality":
			return yield (type as LowCardinalityType).nested;
		case "tuple":
			for (const element of (type as TupleType).elements) yield* streamTypes(element);
			return;
		case "map":
			yield* streamTypes((type as MapType).key);
			return yield* streamTypes((type as MapType).value);
		case "variant": {
			// Which type a row has, the values, and which rows of a variant are null.
			const { variants } = type as VariantType;
			yield types.uint8;
			for (const variant of variants) yield* streamTypes(variant);
			for (const _ of variants) yield types.uint8;
			return;
		}
		case "dynamic":
			return yield undefined;
		case "json": {
			yield undefined;
			const typed = [...((type as JsonLike).typedPaths ?? [])].sort(([a], [b]) => (a < b ? -1 : 1));
			for (const [, nested] of typed) yield* streamTypes(nested);
			yield types.string;
			return yield types.string;
		}
		default:
			yield type;
	}
}

export interface CodecChecks {
	/** The setting `allow_suspicious_codecs`. */
	readonly allowSuspicious?: boolean;
	/** The setting `allow_experimental_codecs`. */
	readonly allowExperimental?: boolean;
}

const NOTE = "(Note: you can enable setting 'allow_suspicious_codecs' to skip this check).";

/** Checks the `CODEC(…)` of a column and gives it with all arguments filled in, as `CODEC(Delta(4), ZSTD(1))`. */
export function checkCodec(expression: Expression, type: DataType | undefined, checks: CodecChecks = {}): FunctionCall {
	const parts = codecParts(expression);
	const codecs: CompressionCodec[] = [];
	const args: Expression[] = [];
	let sameForAll = true;
	for (const { name, args: given } of parts) {
		if (name === DEFAULT) {
			if (given) fail("BAD_ARGUMENTS", "Default codec cannot have any arguments, it's just an alias for codec specified in config.xml");
			codecs.push(defaultCodec);
			args.push(identifier(DEFAULT));
			continue;
		}
		let codec: CompressionCodec | undefined;
		for (const streamType of type ? streamTypes(type) : [undefined]) {
			const next = makeCodec(name, given, streamType);
			if (codec && codecKey(codec) !== codecKey(next)) sameForAll = false;
			codec = next;
		}
		if (!codec) return fail("LOGICAL_ERROR", `Cannot find any substream with data type for type ${type?.name}. It's a bug`);
		if (codec.experimental && !checks.allowExperimental) {
			fail(
				"BAD_ARGUMENTS",
				`Codec ${name} is experimental and not meant to be used in production. You can enable it with the 'allow_experimental_codecs' setting.`,
			);
		}
		codecs.push(codec);
		args.push(...codec.description);
	}
	if (!checks.allowSuspicious) checkOrder(codecs, args);
	return sameForAll ? { kind: "function", name: "CODEC", args } : (expression as FunctionCall);
}

function codecKey({ description, detail }: CompressionCodec): string {
	return `${description.map((part) => formatNode(part)).join()} ${detail}`;
}

/** Refuses combinations of codecs that make no sense. */
function checkOrder(codecs: readonly CompressionCodec[], args: readonly Expression[]): void {
	const text = args.map((part) => formatNode(part)).join(", ");
	const count = codecs.length;
	const hasNone = codecs.some(({ method }) => method === none.method);
	const encrypting = codecs.filter(({ encrypts }) => encrypts).length;
	if (count > 1 && hasNone) {
		fail("BAD_ARGUMENTS", `It does not make sense to have codec NONE along with other compression codecs: ${text}. ${NOTE}`);
	}
	if (!hasNone && encrypting !== count && !codecs.some(({ compresses }) => compresses)) {
		fail(
			"BAD_ARGUMENTS",
			`Compression codec ${text} does not compress anything. You may want to add generic compression algorithm after other transformations, like: ${text}, LZ4. ${NOTE}`,
		);
	}
	const refuse = (why: string): never =>
		fail("BAD_ARGUMENTS", `The combination of compression codecs ${text} is meaningless, because ${why}. ${NOTE}`);
	if (encrypting > 0 && codecs.findIndex(({ encrypts }) => encrypts) !== count - encrypting) {
		refuse("it does not make sense to apply any non-post-processing codecs after post-processing ones");
	}
	const generic = codecs.findIndex(({ generic }) => generic);
	if (generic >= 0 && generic !== count - 1 - encrypting) {
		refuse("it does not make sense to apply any transformations after generic compression algorithm");
	}
}
