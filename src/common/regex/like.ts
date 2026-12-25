/** Patterns of LIKE; all texts are byte strings. */
import { DbError } from "../errors.ts";
import { QuickRegex } from "./quick.ts";

/** The regular expression that a pattern stands for: `%` is any text, `_` any character, and a backslash takes that away. */
export function likeToRegex(pattern: string): string {
	let result = pattern.startsWith("%") ? "" : "^";
	for (let i = pattern.startsWith("%") ? 1 : 0; i < pattern.length; i++) {
		const char = pattern[i]!;
		if (char === "%") {
			if (i + 1 === pattern.length) return result;
			result += ".*";
		} else if (char === "_") result += ".";
		else if (char === "\\") {
			const next = pattern[i + 1];
			if (next === undefined) throw new DbError("CANNOT_PARSE_ESCAPE_SEQUENCE", "Invalid escape sequence at the end of LIKE pattern");
			if (next === "%" || next === "_") result += next;
			else result += "\\\\";
			// A backslash in front of any other character stands for itself.
			if (next === "%" || next === "_" || next === "\\") i++;
		} else result += "^$.[|()?*+{".includes(char) ? `\\${char}` : char;
	}
	return `${result}$`;
}

/** The text that has to be found for a pattern like `%text%`; undefined for any other pattern. */
export function likeSubstring(pattern: string): string | undefined {
	if (pattern.length < 2 || !pattern.startsWith("%") || !pattern.endsWith("%")) return undefined;
	const inside = pattern.slice(1, -1);
	if (/^(?:[^%_\\]|\\.)*$/s.test(inside)) return inside.replace(/\\(.)/gs, "$1");
	return undefined;
}

/** A matcher for a pattern of LIKE, or ILIKE if `caseless`. */
export function compileLike(pattern: string, caseless = false): QuickRegex {
	return new QuickRegex(likeToRegex(pattern), { caseless });
}

/** True if a single text matches a pattern; both are byte strings. */
export function matchesLike(text: string, pattern: string, caseless = false): boolean {
	const chars = Uint8Array.from(text, (char) => char.charCodeAt(0));
	return compileLike(pattern, caseless).test(chars, 0, chars.length);
}
