import { DbError } from "../../common/errors.ts";
import { type ConfigNode, newNode } from "./node.ts";

/** The part of YAML that configurations use: maps, lists, texts of all kinds, and references to what stands before. */

type YamlValue = string | null | YamlValue[] | Map<string, YamlValue>;

interface Line {
	readonly number: number;
	readonly indent: number;
	/** Without the space in front and without a comment. */
	readonly text: string;
	readonly raw: string;
}

const escapes: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", "0": "\0", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v" };

/** Takes a comment off the end of a line. `#` inside of quotes or of a word does not start one. */
function withoutComment(text: string): string {
	let quote = "";
	for (let i = 0; i < text.length; i++) {
		const character = text[i]!;
		if (quote) {
			if (quote === '"' && character === "\\") i++;
			else if (character === quote) quote = "";
		} else if ((character === '"' || character === "'") && (i === 0 || /[\s[{,:]/.test(text[i - 1]!))) quote = character;
		else if (character === "#" && (i === 0 || /\s/.test(text[i - 1]!))) return text.slice(0, i).trimEnd();
	}
	return text.trimEnd();
}

class YamlReader {
	readonly #source: string;
	readonly #lines: Line[];
	#at = 0;
	readonly #anchors = new Map<string, YamlValue>();

	constructor(text: string, source: string) {
		this.#source = source;
		this.#lines = text
			.replaceAll("\r\n", "\n")
			.split("\n")
			.map((raw, i) => {
				const indent = raw.length - raw.trimStart().length;
				return { number: i + 1, indent, text: withoutComment(raw.slice(indent)), raw };
			});
	}

	fail(message: string): never {
		const line = this.#lines[Math.min(this.#at, this.#lines.length - 1)]?.number ?? 1;
		throw new DbError(
			"CANNOT_PARSE_YAML",
			`Unable to parse YAML configuration file ${this.#source}, yaml-cpp: error at line ${line}: ${message}`,
		);
	}

	/** The next line that says something. */
	#peek(): Line | undefined {
		while (this.#at < this.#lines.length) {
			const line = this.#lines[this.#at]!;
			if (line.text !== "" && !/^(---|\.\.\.|%)/.test(line.raw)) return line;
			this.#at++;
		}
		return undefined;
	}

	document(): YamlValue {
		const value = this.#block(0);
		if (this.#peek()) this.fail("end of map not found");
		return value;
	}

	#block(least: number): YamlValue {
		const line = this.#peek();
		if (!line || line.indent < least) return null;
		if (/^-(\s|$)/.test(line.text)) return this.#list(line.indent);
		if (this.#key(line.text)) return this.#map(line.indent);
		this.#at++;
		return this.#value(line.text, line.indent - 1);
	}

	/** Splits `key: value`. */
	#key(text: string): { key: string; rest: string } | undefined {
		const match = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'[{][^#]*?)\s*:(?=\s|$)\s*(.*)$/s.exec(text);
		return match ? { key: this.#scalar(match[1]!) ?? "", rest: match[2]! } : undefined;
	}

	#list(indent: number): YamlValue[] {
		const items: YamlValue[] = [];
		for (let line = this.#peek(); line && line.indent === indent && /^-(\s|$)/.test(line.text); line = this.#peek()) {
			const rest = line.text.slice(1).trimStart();
			if (rest === "") {
				this.#at++;
				items.push(this.#block(indent + 1));
				continue;
			}
			// What stands behind the dash is a block of its own that starts further to the right.
			const inner = indent + line.text.length - rest.length;
			this.#lines[this.#at] = { ...line, indent: inner, text: rest, raw: " ".repeat(inner) + rest };
			items.push(this.#block(inner));
		}
		return items;
	}

	#map(indent: number): Map<string, YamlValue> {
		const map = new Map<string, YamlValue>();
		for (let line = this.#peek(); line && line.indent === indent; line = this.#peek()) {
			const entry = this.#key(line.text);
			if (!entry) this.fail("illegal map value");
			this.#at++;
			let value: YamlValue;
			if (entry.rest === "") {
				const next = this.#peek();
				// A list may stand right below its key.
				value = next && next.indent === indent && /^-(\s|$)/.test(next.text) ? this.#list(indent) : this.#block(indent + 1);
			} else value = this.#value(entry.rest, indent);
			if (entry.key === "<<" && value instanceof Map) {
				for (const [name, inherited] of value) if (!map.has(name)) map.set(name, inherited);
			} else map.set(entry.key, value);
		}
		const next = this.#peek();
		if (next && next.indent > indent) this.fail("bad indentation of a mapping entry");
		return map;
	}

	#value(text: string, indent: number): YamlValue {
		const anchor = /^&(\S+)\s*(.*)$/s.exec(text);
		if (anchor) {
			const value = anchor[2] === "" ? this.#block(indent + 1) : this.#value(anchor[2]!, indent);
			this.#anchors.set(anchor[1]!, value);
			return value;
		}
		if (text.startsWith("*")) {
			const name = text.slice(1);
			return this.#anchors.get(name) ?? this.fail(`the referenced anchor is not defined: ${name}`);
		}
		const tag = /^!\S*\s*(.*)$/s.exec(text);
		if (tag) return this.#value(tag[1]!, indent);
		if (/^[|>][+-]?\d?[+-]?$/.test(text)) return this.#textBlock(text, indent);
		if (/^[[{]/.test(text)) return this.#flow(text);
		let whole = text;
		const isOpen = (): boolean =>
			(/^"/.test(whole) && !/^"(?:[^"\\]|\\.)*"$/s.test(whole)) || (/^'/.test(whole) && !/^'(?:[^']|'')*'$/s.test(whole));
		const isQuoted = /^["']/.test(text);
		for (let line = this.#lines[this.#at]; line; line = this.#lines[this.#at]) {
			if (isQuoted ? !isOpen() : line.text === "" || line.indent <= indent) break;
			this.#at++;
			whole += line.text === "" ? "\n" : ` ${isQuoted ? line.raw.trim() : line.text}`;
		}
		return this.#scalar(whole);
	}

	/** Lines behind `|` or `>`. */
	#textBlock(header: string, indent: number): string {
		const lines: string[] = [];
		let own = /\d/.test(header) ? indent + Number(/\d/.exec(header)![0]) : -1;
		for (; this.#at < this.#lines.length; this.#at++) {
			const { raw } = this.#lines[this.#at]!;
			const spaces = raw.length - raw.trimStart().length;
			if (raw.trim() === "") {
				lines.push("");
				continue;
			}
			if (own < 0) own = spaces;
			if (spaces < own || own <= indent) break;
			lines.push(raw.slice(own));
		}
		let text = header.startsWith("|") ? lines.join("\n") : lines.join("\n").replace(/([^\n])\n(?=[^\n\s])/g, "$1 ");
		if (!header.includes("+")) text = text.replace(/\n+$/, "");
		return header.includes("-") ? text : `${text}\n`;
	}

	#flow(start: string): YamlValue {
		let text = start;
		const balance = (): number => {
			let depth = 0;
			for (const [piece] of text.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[[\]{}]/g)) {
				if (piece === "[" || piece === "{") depth++;
				else if (piece === "]" || piece === "}") depth--;
			}
			return depth;
		};
		while (balance() > 0 && this.#at < this.#lines.length) text += ` ${this.#lines[this.#at++]!.text}`;
		const pieces = [...text.matchAll(/\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[[\]{},]|:(?=[\s[{"'])|(?:[^,[\]{}:]|:(?![\s[{"']))+)/g)].map(
			([, piece]) => piece!.trim(),
		);
		let at = 0;
		const read = (): YamlValue => {
			const piece = pieces[at++];
			if (piece === undefined) return this.fail("end of sequence flow not found");
			if (piece === "[") {
				const items: YamlValue[] = [];
				while (pieces[at] !== "]") {
					items.push(read());
					if (pieces[at] === ",") at++;
				}
				at++;
				return items;
			}
			if (piece !== "{") return this.#scalar(piece);
			const map = new Map<string, YamlValue>();
			while (pieces[at] !== "}") {
				const key = String(read());
				if (pieces[at] === ":") at++;
				map.set(key, pieces[at] === "," || pieces[at] === "}" ? null : read());
				if (pieces[at] === ",") at++;
			}
			at++;
			return map;
		};
		return read();
	}

	#scalar(text: string): string | null {
		if (/^".*"$/s.test(text)) {
			return text
				.slice(1, -1)
				.replace(/\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|(.))/gis, (_, hex?: string, long?: string, character = "") =>
					hex || long ? String.fromCodePoint(Number.parseInt((hex ?? long)!, 16)) : (escapes[character] ?? character),
				);
		}
		if (/^'.*'$/s.test(text)) return text.slice(1, -1).replaceAll("''", "'");
		return /^(|~|null|Null|NULL)$/.test(text) ? null : text;
	}
}

/** Puts a value into an element. Items of a list repeat the element. */
function addTo(parent: ConfigNode, name: string, value: YamlValue): void {
	const add = (item: YamlValue): void => {
		const node = newNode(name);
		parent.children.push(node);
		fill(node, item);
	};
	if (Array.isArray(value) && value.length > 0) for (const item of value) add(item);
	else add(value);
}

function fill(node: ConfigNode, value: YamlValue): void {
	if (typeof value === "string") node.text = value;
	else if (value instanceof Map) {
		for (const [key, item] of value) {
			if (key.startsWith("@") && typeof item === "string") node.attributes.set(key.slice(1), item);
			else addTo(node, key, item);
		}
	}
}

/** Reads a configuration in YAML. */
export function parseYaml(text: string, source = ""): ConfigNode {
	const root = newNode("proton");
	fill(root, new YamlReader(text, source).document());
	return root;
}
