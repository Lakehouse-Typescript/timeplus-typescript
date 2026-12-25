import { StringBuilder } from "../../columns/index.ts";
import type { ByteString } from "../../common/bstr.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { JsonDocument, JsonKind } from "../../serialization/json-document.ts";
import { types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type Texts, textsOf } from "../text/texts.ts";
import { wrongCount } from "./base.ts";
import { tolerantStyle, writeText, writeValue } from "./writer.ts";

/** The members of an object, whose names can come more than once. Names, and values that are not objects, are kept as they are written. */
type Members = [name: ByteString, value: Members | ByteString][];

const text = new ByteWriter(256);

function written(write: typeof writeValue, document: JsonDocument, at: number): ByteString {
	text.clear();
	write(text, document, at, tolerantStyle);
	return text.toString();
}

function readObject(document: JsonDocument, at: number): Members {
	const members: Members = [];
	for (let i = at + 1, end = document.next(at); i < end; i = document.next(i + 1)) {
		const isObject = document.kind(i + 1) === JsonKind.object;
		members.push([written(writeText, document, i), isObject ? readObject(document, i + 1) : written(writeValue, document, i + 1)]);
	}
	return members;
}

/** Puts the members of `source` into `target`; only objects under the same name are merged, else the last one wins. */
function merge(target: Members, source: Members): void {
	for (const [name, value] of source) {
		const known = target.find((member) => member[0] === name);
		if (!known) target.push([name, value]);
		else if (typeof known[1] === "string" || typeof value === "string") known[1] = value;
		else merge(known[1], value);
	}
}

const textOf = (members: Members): ByteString =>
	`{${members.map(([name, value]) => `${name}:${typeof value === "string" ? value : textOf(value)}`).join(",")}}`;

const wrongJson = (problem: string): DbError => new DbError("BAD_ARGUMENTS", `Wrong JSON string to merge${problem}`);

/** Reads one object, up to the first zero byte. */
function parse(document: JsonDocument, { chars, offsets, step }: Texts, row: number): Members {
	const start = offsets[row * step]!;
	const end = offsets[row * step + 1]!;
	const zero = chars.indexOf(0, start);
	const hasMark = end - start >= 3 && chars[start] === 0xef && chars[start + 1] === 0xbb && chars[start + 2] === 0xbf;
	if (hasMark) throw wrongJson(": Invalid value.");
	if (!document.parse(chars, start, zero >= 0 && zero < end ? zero : end, true)) throw wrongJson(`: ${document.problem}`);
	if (document.kind(0) !== JsonKind.object) throw wrongJson(". Expected JSON object");
	return readObject(document, 0);
}

register({
	name: "json_merge_patch",
	returnType(args) {
		if (args.length === 0) throw wrongCount("json_merge_patch", "requires at least one argument.");
		if (args.every(({ type }) => type.id === "string")) return types.string;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Function json_merge_patch requires string arguments");
	},
	execute(args, _resultType, rows) {
		const [first, ...others] = args.map(({ column }) => textsOf(column));
		const document = new JsonDocument();
		const merged = Array.from({ length: rows }, (_, row) => parse(document, first!, row));
		for (const texts of others) for (const [row, members] of merged.entries()) merge(members, parse(document, texts, row));
		const output = new StringBuilder(rows);
		for (const members of merged) output.append(textOf(members));
		return output.finish();
	},
});
