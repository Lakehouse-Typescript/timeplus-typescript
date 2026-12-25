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

/** Reads values from a configuration. */
export class Configuration {
	/** Another one takes its place when the file was read again. */
	root: ConfigNode;
	/** Values from the command line, which come first. */
	readonly #overrides: ReadonlyMap<string, string>;

	constructor(root: ConfigNode, overrides: ReadonlyMap<string, string> = new Map()) {
		this.root = root;
		this.#overrides = overrides;
	}

	has(path: string): boolean {
		return this.#overrides.has(path) || nodeAt(this.root, path) !== undefined;
	}

	get(path: string): string | undefined {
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
		return text === undefined || text === "" ? otherwise : Number(text);
	}

	bool(path: string, otherwise = false): boolean {
		const text = this.get(path)?.toLowerCase();
		if (text === undefined || text === "") return otherwise;
		return /^(true|yes|on)$/.test(text) || Number(text) > 0;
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

	/** Texts of all elements with a name in an element. */
	list(path: string, name: string): string[] {
		return (nodeAt(this.root, path)?.children ?? []).filter((child) => child.name === name).map(({ text }) => text.trim());
	}

	/** A part of the configuration as one of its own. */
	section(path: string): Configuration | undefined {
		const prefix = `${path}.`;
		const overrides = [...this.#overrides]
			.filter(([key]) => key.startsWith(prefix))
			.map(([key, value]) => [key.slice(prefix.length), value]);
		const node = nodeAt(this.root, path) ?? (overrides.length > 0 ? newNode(path) : undefined);
		return node && new Configuration(node, new Map(overrides as [string, string][]));
	}
}
