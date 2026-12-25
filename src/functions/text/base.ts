/** Bytes as Base58 and Base64 and back. */
import { StringBuilder } from "../../columns/index.ts";
import { base64Length, decodeBase58, decodeBase64, encodeBase58, encodeBase64 } from "../../common/base64.ts";
import { bytesToString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, isStringOrFixedString, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { textsOf } from "./texts.ts";

type Convert = (source: Uint8Array, start: number, end: number, target: Uint8Array, at: number) => number;

interface ConversionOptions {
	readonly aliases?: readonly string[];
	readonly accepts: (type: DataType) => boolean;
	/** What an error says about the argument. */
	readonly place: string;
	/** The most bytes that a text of so many bytes gives. */
	readonly size: (length: number) => number;
	/** The error for a text that cannot be read. Without it such a text gives an empty one. */
	readonly refuse?: (text: string) => DbError;
}

function conversion(name: string, convert: Convert, { aliases, accepts, place, size, refuse }: ConversionOptions): FunctionDefinition {
	return {
		name,
		aliases,
		exactNames: aliases,
		arity: 1,
		dynamicResult: types.string,
		returnType([arg]) {
			if (accepts(arg!.type)) return types.string;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${arg!.type.name} of ${place.replace("%", name)}`);
		},
		execute([arg], _resultType, rows) {
			const { chars, offsets } = textsOf(arg!.column);
			const builder = new StringBuilder(rows, size(offsets[rows]! - offsets[0]!));
			for (let row = 0; row < rows; row++) {
				const start = offsets[row]!;
				const end = offsets[row + 1]!;
				const at = builder.reserve(size(end - start));
				const stop = convert(chars, start, end, builder.chars, at);
				if (stop < 0 && refuse) throw refuse(bytesToString(chars, start, end));
				builder.commit(stop < 0 ? at : stop);
			}
			return builder.finish();
		},
	};
}

const base58 = {
	accepts: ({ id }: DataType) => id === "string",
	place: "first argument of function %. Must be string.",
};
const base64 = {
	accepts: isStringOrFixedString,
	place: "1st argument of function %. Must be fixed_string or string.",
};
const decoded58 = { ...base58, size: (length: number) => length };
const decoded64 = { ...base64, size: (length: number) => Math.ceil(length / 4) * 3 };

register(
	conversion("base58_encode", encodeBase58, { ...base58, size: (length) => Math.ceil(length * 1.4) }),
	conversion("base58_decode", decodeBase58, {
		...decoded58,
		refuse: () => new DbError("BAD_ARGUMENTS", "Invalid Base58 value, cannot be decoded"),
	}),
	conversion("try_base58_decode", decodeBase58, decoded58),
	conversion("base64_encode", encodeBase64, { ...base64, aliases: ["to_base64"], size: base64Length }),
	conversion("base64_decode", decodeBase64, {
		...decoded64,
		aliases: ["from_base64"],
		refuse: (text) => new DbError("INCORRECT_DATA", `Failed to base64_decode input '${text}'`),
	}),
	conversion("try_base64_decode", decodeBase64, decoded64),
);
