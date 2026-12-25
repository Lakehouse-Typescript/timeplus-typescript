import { DbError } from "../../common/errors.ts";
import { findHints } from "../../common/hints.ts";

/** An element of a configuration, as in XML: a name, attributes, and text or further elements. */
export interface ConfigNode {
	readonly name: string;
	attributes: Map<string, string>;
	/** Text between the elements. */
	text: string;
	children: ConfigNode[];
}

export function newNode(name: string, children: ConfigNode[] = [], text = ""): ConfigNode {
	return { name, attributes: new Map(), text, children };
}

export function cloneConfigNode(node: ConfigNode): ConfigNode {
	return { ...node, attributes: new Map(node.attributes), children: node.children.map(cloneConfigNode) };
}

/** Finds an element by a path such as `a.b[1].c` or `a/b`. */
export function nodeAt(root: ConfigNode, path: string): ConfigNode | undefined {
	let node: ConfigNode | undefined = root;
	for (const step of path.split(/[./]/)) {
		if (step === "") continue;
		const [, name = step, index = "0"] = /^(.*)\[(\d+)\]$/.exec(step) ?? [];
		node = node.children.filter((child) => child.name === name)[Number(index)];
		if (!node) return undefined;
	}
	return node;
}

/** The paths of all values in an element. */
function pathsIn(node: ConfigNode, prefix = ""): string[] {
	return node.children.flatMap((child) => (child.children.length > 0 ? pathsIn(child, `${prefix}${child.name}.`) : prefix + child.name));
}

/** Reads values from a configuration. */
export class Configuration {
	/** Another one takes its place when the file was read again. */
	root: ConfigNode;
	/** Values from the command line, which come first. */
	readonly #overrides: ReadonlyMap<string, string>;
	/** Whatever somebody has asked for, whether it was there or not. */
	readonly #asked: Set<string>;
	/** Where a section stands in the whole. */
	readonly #prefix: string;

	constructor(root: ConfigNode, overrides: ReadonlyMap<string, string> = new Map(), asked = new Set<string>(), prefix = "") {
		this.root = root;
		this.#overrides = overrides;
		this.#asked = asked;
		this.#prefix = prefix;
	}

	#ask(path: string): void {
		this.#asked.add((this.#prefix + path).replaceAll("/", ".").replace(/\[\d+\]/g, ""));
	}

	/** Values that nobody has asked for and that look like a mistake in the name of one, with the names that may be meant. */
	misspelled(): [path: string, hints: string[]][] {
		const given = [...this.#overrides.keys()];
		const all = pathsIn(this.root);
		// Where both names are there, the right one is no hint.
		const inOne = (paths: readonly string[], others: readonly string[]): [string, string[]][] =>
			paths
				.filter((path) => !this.#asked.has(path.replace(/\[\d+\]/g, "")))
				.map((path) => [path, findHints(path, this.#asked, 2, 2).filter((name) => !others.includes(name))]);
		return [...inOne(given, given), ...inOne(all, [...given, ...all])].filter(([, hints]) => hints.length > 0);
	}

	has(path: string): boolean {
		this.#ask(path);
		return this.#overrides.has(path) || nodeAt(this.root, path) !== undefined;
	}

	get(path: string): string | undefined {
		this.#ask(path);
		const given = this.#overrides.get(path);
		if (given !== undefined) return given;
		const node = nodeAt(this.root, path);
		return node && node.children.length === 0 ? node.text.trim() : undefined;
	}

	string(path: string, otherwise = ""): string {
		return this.get(path) ?? otherwise;
	}

	number(path: string, otherwise = 0): number {
		const text = this.get(path);
		if (text === undefined || text === "") return otherwise;
		const number = Number(text);
		if (Number.isNaN(number)) throw this.#invalid(path, text, "number");
		return number;
	}

	bool(path: string, otherwise = false): boolean {
		const text = this.get(path)?.toLowerCase();
		if (text === undefined || text === "") return otherwise;
		if (/^(true|yes|on)$/.test(text)) return true;
		if (!/^(false|no|off)$/.test(text) && Number.isNaN(Number(text))) throw this.#invalid(path, text, "yes or no");
		return Number(text) > 0;
	}

	#invalid(path: string, text: string, kind: string): DbError {
		return new DbError(
			"INVALID_CONFIG_PARAMETER",
			`The value of ${this.#prefix}${path} in the configuration is not a valid ${kind}: ${text}`,
		);
	}

	/** Names of the elements in an element. Those with the same name are told apart with a number: `rule`, `rule[1]`. */
	keys(path: string): string[] {
		const counts = new Map<string, number>();
		const names = (nodeAt(this.root, path)?.children ?? []).map(({ name }) => {
			const count = counts.get(name) ?? 0;
			counts.set(name, count + 1);
			return count === 0 ? name : `${name}[${count}]`;
		});
		const prefix = path === "" ? "" : `${path}.`;
		const given = [...this.#overrides.keys()]
			.filter((key) => key.startsWith(prefix))
			.map((key) => key.slice(prefix.length).split(".", 1)[0]!);
		return [...new Set([...names, ...given])];
	}

	/** Texts of all elements with a name in an element. A value from the command line takes the place of all of them. */
	list(path: string, name: string): string[] {
		const full = path === "" ? name : `${path}.${name}`;
		this.#ask(full);
		const given = this.#overrides.get(full);
		if (given !== undefined) return [given];
		return (nodeAt(this.root, path)?.children ?? []).filter((child) => child.name === name).map(({ text }) => text.trim());
	}

	/** A part of the configuration as one of its own. */
	section(path: string): Configuration | undefined {
		const prefix = `${path}.`;
		const overrides = [...this.#overrides]
			.filter(([key]) => key.startsWith(prefix))
			.map(([key, value]) => [key.slice(prefix.length), value]);
		const node = nodeAt(this.root, path) ?? (overrides.length > 0 ? newNode(path) : undefined);
		return node && new Configuration(node, new Map(overrides as [string, string][]), this.#asked, this.#prefix + prefix);
	}
}
