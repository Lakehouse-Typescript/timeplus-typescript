/** `grok`: named parts of texts, found with patterns that are made of other patterns. */
import { ColumnMap, StringBuilder } from "../../columns/index.ts";
import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { Regex, RegexError } from "../../common/regex/index.ts";
import { MapType, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { constantValue } from "../function.ts";
import { defaultGrokPatterns } from "./grok-patterns.ts";
import { constantBytes, textsOf } from "./texts.ts";

export type GrokPatterns = ReadonlyMap<string, string>;

declare module "../function.ts" {
	interface FunctionServices {
		/** The patterns of the server, if it has its own ones. */
		readonly grokPatterns?: GrokPatterns;
	}
}

/** Reads lines of a name, a space or tab, and a pattern. Empty lines and comments, which begin with `#` or `//`, do not count. */
export function parseGrokPatterns(text: string): GrokPatterns {
	const patterns = new Map<string, string>();
	for (const line of text.split("\n")) {
		const [, name, pattern] = /^(?!#|\/\/)([^ \t]+)[ \t](.*)$/s.exec(line.trim()) ?? [];
		if (name !== undefined && !patterns.has(name)) patterns.set(name, pattern!);
	}
	return patterns;
}

let defaults: GrokPatterns | undefined;

const refuse = (message: string) => new DbError("UNSUPPORTED_PARAMETER", message);

/** Puts regular expressions in place of `%{NAME}` and `%{NAME:key}`. */
function expand(pattern: string, patterns: GrokPatterns): string {
	const keys = new Set<string>();
	let text = pattern;
	for (;;) {
		const match = /%\{([a-zA-Z0-9_]+)(?::([a-zA-Z0-9_]+))?\}/.exec(text);
		if (!match) return text;
		const [whole, name, key] = match;
		const inside = patterns.get(name!);
		if (inside === undefined) throw refuse(`No support pattern name '${name}', you can define a new grok pattern.`);
		text = `${text.slice(0, match.index)}(?${key ? `P<${key}>` : ":"}${inside})${text.slice(match.index + whole.length)}`;
		if (!key) continue;
		if (keys.has(key)) throw refuse(`There are duplicate capture names '${key}' in pattern.`);
		keys.add(key);
	}
}

function compile(pattern: string): Regex {
	try {
		new Regex(pattern);
		// The whole text has to match.
		return new Regex(`\\A(?:${pattern})\\z`);
	} catch (error) {
		if (error instanceof RegexError) throw refuse(`Invalid pattern: ${error.message}`);
		throw error;
	}
}

function checkTypes(args: readonly { readonly type: { readonly id: string } }[]): MapType {
	for (const [i, name] of ["context", "pattern"].entries()) {
		if (args[i]!.type.id === "string") continue;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `The first arugment '${name}' of function 'grok' shall be string`);
	}
	return new MapType(types.string, types.string);
}

register({
	name: "grok",
	arity: 2,
	ownLowCardinality: true,
	returnType(args, { services }) {
		const type = checkTypes(args);
		const pattern = args[1]!.constant;
		if (!pattern) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "The second argument 'pattern' of function 'grok' shall be constant string");
		}
		defaults ??= parseGrokPatterns(defaultGrokPatterns);
		compile(expand(constantValue(args[1]!) as string, services?.grokPatterns ?? defaults));
		return type;
	},
	execute([text, pattern], _resultType, rows, { services }) {
		defaults ??= parseGrokPatterns(defaultGrokPatterns);
		const regex = compile(expand(bytesToString(constantBytes(pattern!)), services?.grokPatterns ?? defaults));
		const named = regex.names.flatMap((name, i) => (name === undefined ? [] : [{ name: stringToBytes(name), slot: 2 * i + 2 }]));
		const { chars, offsets } = textsOf(text!.column);
		const slots = new Int32Array(2 * regex.groups + 2);
		const keys = new StringBuilder(rows * named.length);
		const values = new StringBuilder(rows * named.length);
		const ends = new Uint32Array(rows + 1);
		for (let row = 0; row < rows; row++) {
			const start = offsets[row]!;
			if (regex.find(chars, start, offsets[row + 1]!, start, slots)) {
				for (const { name, slot } of named) {
					keys.appendBytes(name);
					values.appendBytes(chars, Math.max(slots[slot]!, 0), Math.max(slots[slot + 1]!, 0));
				}
			}
			ends[row + 1] = keys.size;
		}
		return ColumnMap.from(ends, keys.finish(), values.finish());
	},
});
