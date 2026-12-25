import {
	appendCompressedBlock,
	blockSize,
	type CompressionCodec,
	codecByName as codecNamed,
	codecOf,
	compressBlock,
	decompressBlock,
	defaultCodec,
} from "../../common/compression/index.ts";
import type { Expression } from "../../parser/ast.ts";
import { formatNode } from "../../parser/format.ts";
import { parseExpression } from "../../parser/index.ts";
import type { DataType } from "../../types/index.ts";
import type { BlockCodec } from "./output.ts";

/** The codec that a part has for columns without one of their own. */
export interface PartCodec {
	readonly codec: CompressionCodec;
	/** As `CODEC(…)`. */
	readonly expression: Expression;
}

export const partCodec = (codec: CompressionCodec = defaultCodec): PartCodec => ({
	codec,
	expression: { kind: "function", name: "CODEC", args: [...codec.description] },
});

/** The content of `default_compression_codec.txt`. */
export const writePartCodec = ({ expression }: PartCodec): string => formatNode(expression);

export function readPartCodec(text: string): PartCodec {
	const expression = parseExpression(text.trim());
	return { codec: codecOf(expression), expression };
}

const known = new WeakMap<CompressionCodec, BlockCodec>();

function framed(codec: CompressionCodec): BlockCodec {
	let result = known.get(codec);
	if (!result) {
		const id = `${codec.description.map((part) => formatNode(part)).join(", ")} ${codec.detail ?? ""}`;
		result = { id, compress: (bytes, start, end, output) => appendCompressedBlock(output, codec, bytes, start, end) };
		known.set(codec, result);
	}
	return result;
}

export interface CodecChoice {
	/** Type of the values in the stream, if there is one. */
	readonly type: DataType | undefined;
	/** Leave out codecs for values of one size. */
	readonly generic: boolean;
	readonly default: PartCodec;
}

/** The codec for a stream of a column whose definition has the given `CODEC(…)`. */
export function chooseCodec(expression: Expression | undefined, { type, generic, default: standard }: CodecChoice): BlockCodec {
	const options = { current: standard.codec, onlyGeneric: generic, ...(type && !generic && { type }) };
	return framed(codecOf(expression ?? standard.expression, options));
}

const byText = new Map<string, BlockCodec>();

/** Codecs of settings, such as `ZSTD(3)`. */
export function codecByText(text: string): BlockCodec {
	let codec = byText.get(text);
	if (!codec) {
		const isPlain = /^\w+$/.test(text);
		codec = framed(isPlain ? codecNamed(text) : codecOf(parseExpression(`CODEC(${text})`)));
		byText.set(text, codec);
	}
	return codec;
}

/** Decompresses all blocks of a small file. */
export function decompressAll(bytes: Uint8Array): Uint8Array {
	const parts: Uint8Array[] = [];
	for (let at = 0; at < bytes.length; at += blockSize(bytes, at)!) parts.push(decompressBlock(bytes, at));
	if (parts.length === 1) return parts[0]!;
	const result = new Uint8Array(parts.reduce((total, { length }) => total + length, 0));
	let at = 0;
	for (const part of parts) {
		result.set(part, at);
		at += part.length;
	}
	return result;
}

/** Turns the body of `checksums.txt` into a compressed block and back. */
export const checksumsCompression = {
	compress: (bytes: Uint8Array): Uint8Array => compressBlock(defaultCodec, bytes),
	decompress: decompressAll,
};
