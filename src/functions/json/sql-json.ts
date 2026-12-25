/** Values out of texts with JSON, found by a path as in the SQL standard. */
import type { ArrayBuilder, ColumnBuilder, StringBuilder } from "../../columns/index.ts";
import { VectorBuilder } from "../../columns/index.ts";
import type { ByteString } from "../../common/bstr.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { JsonDocument, JsonKind } from "../../serialization/json-document.ts";
import { ArrayType, type DataType, NullableType, types } from "../../types/index.ts";
import { checkArguments } from "../arguments.ts";
import { register } from "../core/define.ts";
import { type ArgumentInfo, constantValue, type FunctionDefinition, wrapNulls } from "../function.ts";
import { textsOf } from "../text/texts.ts";
import { JsonPathWalker, parseJsonPath } from "./path.ts";
import { strictStyle, writeValue } from "./writer.ts";

const text = new ByteWriter(256);

function appendValue(output: StringBuilder, document: JsonDocument, at: number): void {
	if (document.kind(at) === JsonKind.string) {
		const { bytes, start, end } = document.bytes(at);
		output.appendBytes(bytes, start, end);
		return;
	}
	text.clear();
	writeValue(text, document, at, strictStyle);
	output.appendBytes(text.bytes, 0, text.length);
}

/** All arguments but the first one. */
const places = Array.from({ length: 1000 }, (_, i) => i + 1);

function checkPaths(name: string, args: readonly ArgumentInfo[], count: number): void {
	args.slice(1, count + 1).forEach(({ type }, i) => {
		if (type.id === "string") return;
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`Function ${name} require argument ${i + 1} to be JSONPath of type string, illegal type: ${type.name}`,
		);
	});
}

function pathFunction(
	name: string,
	type: DataType,
	/** Appends a row for a valid document, or gives false if nothing was found. */
	append: (output: ColumnBuilder, document: JsonDocument, walkers: readonly JsonPathWalker[]) => boolean,
): FunctionDefinition {
	const takesMany = name === "json_values";
	return {
		name,
		category: "JSON",
		constantArguments: takesMany ? places : [1],
		returnType(args, context) {
			const most = context.settings.number("max_number_of_parameters_for_json_values");
			if (takesMany && args.length > most) {
				throw new DbError(
					"TOO_MANY_ARGUMENTS_FOR_FUNCTION",
					`Too many arguments for function json_values, expected at most ${most}, actual is ${args.length}`,
				);
			}
			if (args.length < 2) throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", "JSONPath functions require at least 2 arguments");
			const [json] = args;
			if (json!.type.id !== "string") {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`JSONPath functions require first argument to be JSON of string, illegal type: ${json!.type.name}`,
				);
			}
			checkPaths(name, args, takesMany ? args.length - 1 : 1);
			return type;
		},
		execute(args, _resultType, rows, context) {
			const maxDepth = context.settings.number("max_parser_depth");
			const paths = args.slice(1, takesMany ? undefined : 2).map((arg) => parseJsonPath(constantValue(arg) as ByteString, maxDepth));
			const output = type.createColumn().builder(rows);
			if (rows > 0 && !context.settings.bool("allow_simdjson")) {
				throw new DbError("NOT_IMPLEMENTED", "Functions JSON* are not supported");
			}
			const walkers = paths.map((path) => new JsonPathWalker(path));
			const { chars, offsets, step } = textsOf(args[0]!.column);
			const document = new JsonDocument();
			for (let row = 0; row < rows; row++) {
				const isValid = document.parse(chars, offsets[row * step]!, offsets[row * step + 1]!);
				if (isValid) for (const walker of walkers) walker.start(document);
				if (!isValid || !append(output, document, walkers)) output.appendDefault();
			}
			return output.finish();
		},
	};
}

register(
	pathFunction("json_exists", types.bool, (output, _document, [walker]) => {
		(output as VectorBuilder).append(walker!.next() < 0 ? 0 : 1);
		return true;
	}),
	pathFunction("json_value", types.string, (output, document, [walker]) => {
		const at = walker!.next();
		if (at < 0) return false;
		appendValue(output as StringBuilder, document, at);
		return true;
	}),
	pathFunction("json_query", types.string, (output, document, [walker]) => {
		let at = walker!.next();
		if (at < 0) return false;
		text.clear();
		text.u8(91);
		for (;;) {
			writeValue(text, document, at, strictStyle);
			at = walker!.next();
			if (at < 0) break;
			text.text(", ");
		}
		text.u8(93);
		(output as StringBuilder).appendBytes(text.bytes, 0, text.length);
		return true;
	}),
	pathFunction("json_values", new ArrayType(types.string), (output, document, walkers) => {
		const { data } = output as ArrayBuilder;
		for (const walker of walkers) {
			const at = walker.next();
			if (at < 0) data.appendDefault();
			else appendValue(data as StringBuilder, document, at);
		}
		(output as ArrayBuilder).commit();
		return true;
	}),
	{
		name: "json_array_length",
		category: "JSON",
		arity: 1,
		returnType(args) {
			checkArguments("json_array_length", args, [{ name: "json", expected: "String", accepts: ({ id }) => id === "string" }]);
			return new NullableType(types.uint64);
		},
		execute([arg], resultType, rows) {
			const { chars, offsets, step } = textsOf(arg!.column);
			const document = new JsonDocument();
			const lengths = new VectorBuilder("u64", rows);
			const nulls = new Uint8Array(rows);
			for (let row = 0; row < rows; row++) {
				const isArray = document.parse(chars, offsets[row * step]!, offsets[row * step + 1]!) && document.kind(0) === JsonKind.array;
				lengths.appendInteger(isArray ? document.size(0) : 0);
				if (!isArray) nulls[row] = 1;
			}
			return wrapNulls(lengths.finish(), nulls, resultType);
		},
	},
);
