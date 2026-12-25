import { DbError } from "./errors.ts";

/** Puts the values of macros in the place of names such as `{shard}`. Values can have macros in them too. */
export function expandMacros(text: string, macros: ReadonlyMap<string, string>, level = 0): string {
	if (!text.includes("{")) return text;
	const fail = (message: string): DbError => new DbError("SYNTAX_ERROR", message);
	if (level > 0 && text.length > 65_536) throw fail("Too long string while expanding macros");
	if (level >= 10) throw fail(`Too deep recursion while expanding macros: '${text}'`);
	let result = "";
	let position = 0;
	for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", position)) {
		const end = text.indexOf("}", start);
		if (end < 0) throw fail(`Unbalanced { and } in string with macros: '${text}'`);
		const name = text.slice(start + 1, end);
		const value = macros.get(name);
		if (value === undefined) {
			const place = `'${text}' at '${start + 1}'`;
			throw fail(`No macro '${name}' in config while processing substitutions in ${place} or macro is not supported here`);
		}
		result += text.slice(position, start) + value;
		position = end + 1;
	}
	return expandMacros(result + text.slice(position), macros, level + 1);
}
