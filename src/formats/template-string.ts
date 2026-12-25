import { DbError } from "../common/errors.ts";
import type { EscapingRule, FormatSettings } from "../serialization/index.ts";
import { findEscapingRule } from "./escaping-rules.ts";
import { NoSchemaFile, schemaPlace, servicesOf } from "./format-schema.ts";

/** Shows text with names for characters that cannot be seen. */
export function verboseText(text: string): string {
	if (text === "") return "<EMPTY>";
	const names: Readonly<Record<string, string>> = {
		"\0": "<ASCII NUL>",
		"\b": "<BACKSPACE>",
		"\f": "<FORM FEED>",
		"\n": "<LINE FEED>",
		"\r": "<CARRIAGE RETURN>",
		"\t": "<TAB>",
		"\\": "<BACKSLASH>",
		'"': "<DOUBLE QUOTE>",
		"'": "<SINGLE QUOTE>",
	};
	const shown = [...text].map((char) => {
		const code = char.charCodeAt(0);
		return names[char] ?? (code < 32 ? `<0x${code.toString(16).toUpperCase().padStart(2, "0")}>` : char);
	});
	return `"${shown.join("")}"`;
}

/** A template such as `id: ${id:CSV}, name: ${name:Quoted}` in its parts. */
export class TemplateString {
	/** The text in front of the first field, behind it, behind the second and so on. */
	readonly delimiters: string[] = [];
	readonly rules: EscapingRule[] = [];
	readonly names: string[] = [];
	/** The number of the column for each field; undefined for fields without a name, which are skipped. */
	readonly columns: (number | undefined)[] = [];

	constructor(template: string, findColumn: (name: string) => number, allowsIndexes = true) {
		this.#parse(template, findColumn, allowsIndexes);
	}

	/** Reads a template from the directory for schemas. Whatever is wrong with it is shown along with the template. */
	static fromFile(path: string, settings: FormatSettings, findColumn: (name: string) => number, allowsIndexes = true): TemplateString {
		const text = readTemplateFile(path, settings);
		const template = new TemplateString("", findColumn);
		try {
			template.delimiters.pop();
			template.#parse(text, findColumn, allowsIndexes);
		} catch (error) {
			if (error instanceof DbError && error.codeName !== "INVALID_TEMPLATE_FORMAT") template.fail(error.message, template.columns.length);
			throw error;
		}
		return template;
	}

	#parse(template: string, findColumn: (name: string) => number, allowsIndexes: boolean): void {
		let position = 0;
		const got = (): string => template.slice(position, position + 16);
		this.delimiters.push("");
		for (;;) {
			const dollar = template.indexOf("$", position);
			if (dollar < 0) break;
			this.#extend(template.slice(position, dollar));
			position = dollar + 1;
			if (template[position] === "$") {
				this.#extend("$");
				position++;
				continue;
			}
			if (template[position] !== "{") this.fail(`At pos ${position}: Expected '{' or '$' after '$', got "${got()}"`, this.columns.length);
			position++;
			const { name, end } = readName(template, position);
			position = end;
			this.names.push(name);
			const hasRule = template[position] === ":";
			if (!hasRule) {
				if (template[position] !== "}") {
					if (position >= template.length) this.fail("Unbalanced parentheses", this.columns.length);
					this.fail(`At pos ${position}: Expected ':' or '}' after column name "${name}", got "${got()}"`, this.columns.length);
				}
				this.rules.push("None");
				this.delimiters.push("");
			}
			if (name === "") this.columns.push(undefined);
			else if (/^\s*[+-]?\d+$/.test(name)) {
				if (!allowsIndexes) throw new DbError("INVALID_TEMPLATE_FORMAT", "Indexes instead of names are not allowed");
				this.columns.push(Number(name));
			} else this.columns.push(findColumn(name));
			position++;
			if (!hasRule) continue;
			const close = template.indexOf("}", position);
			if (close < 0) this.fail("Unbalanced parentheses", this.columns.length);
			this.rules.push(findEscapingRule(template.slice(position, close)));
			this.delimiters.push("");
			position = close + 1;
		}
		this.#extend(template.slice(position));
	}

	#extend(text: string): void {
		this.delimiters[this.delimiters.length - 1] += text;
	}

	get fields(): number {
		return this.columns.length;
	}

	/** Lists the parts for messages. */
	dump(): string {
		const lines = [`Delimiter 0: ${verboseText(this.delimiters[0]!)}`];
		const fields = Math.max(this.rules.length, this.columns.length);
		for (let i = 0; i < fields; i++) {
			const name = i < this.names.length ? this.names[i] || "<SKIPPED>" : "<ERROR>";
			const column = i < this.columns.length ? (this.columns[i] ?? "<SKIPPED>") : "<ERROR>";
			lines.push(`Column ${i}: "${name}" (mapped to stream column ${column}), Format ${this.rules[i] ?? "<ERROR>"}`);
			lines.push(`Delimiter ${i + 1}: ${i + 1 < this.delimiters.length ? verboseText(this.delimiters[i + 1]!) : "<ERROR>"}`);
		}
		return lines.map((line) => `\n${line}`).join("");
	}

	/** Tells what is wrong with the template, along with all that is known of it. */
	fail(message: string, column: number): never {
		throw new DbError(
			"INVALID_TEMPLATE_FORMAT",
			`Invalid format string for Template: ${message} (near column ${column}). Parsed format string:\n${this.dump()}\n`,
		);
	}
}

/** Reads the name of a field, which may stand in double quotes or backquotes. */
function readName(template: string, start: number): { name: string; end: number } {
	const quote = template[start];
	if (quote !== '"' && quote !== "`") {
		let end = start;
		while (end < template.length && /[A-Za-z0-9_]/.test(template[end]!)) end++;
		return { name: template.slice(start, end), end };
	}
	let name = "";
	for (let i = start + 1; i < template.length; i++) {
		const char = template[i]!;
		if (char === quote) {
			if (template[i + 1] !== quote) return { name, end: i + 1 };
			i++;
			name += quote;
		} else if (char === "\\" && i + 1 < template.length) {
			i++;
			const escapes: Readonly<Record<string, string>> = {
				n: "\n",
				t: "\t",
				r: "\r",
				b: "\b",
				f: "\f",
				0: "\0",
				a: "\x07",
				v: "\v",
				e: "\x1b",
			};
			name += escapes[template[i]!] ?? template[i]!;
		} else name += char;
	}
	throw new DbError("CANNOT_PARSE_QUOTED_STRING", `Cannot parse quoted string: expected closing quote '${quote}'`);
}

function readTemplateFile(name: string, settings: FormatSettings): string {
	const services = servicesOf(settings);
	const { path } = schemaPlace(name, "Template", false, services);
	const text = services.readSchema(path);
	if (text === undefined) throw new NoSchemaFile(services, path);
	return text;
}
