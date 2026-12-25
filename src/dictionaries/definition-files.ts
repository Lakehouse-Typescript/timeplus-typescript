import { toDbError } from "../common/errors.ts";
import type { ConfigNode } from "../server/config/node.ts";
import { type FileDefinition, identify } from "./file-definition.ts";

/** Files that describe dictionaries, as those that the configuration of a server names. */
export interface DefinitionFiles {
	/** All files that there are now. */
	paths(): readonly string[];
	/** When a file was changed last; nothing if it is gone. */
	modified(path: string): number | undefined;
	/** The element at the root of a file. */
	read(path: string): ConfigNode;
}

type Log = (level: "error" | "warning", message: string) => void;

/** The names of the elements that make up a file, each with its place. */
function* placed({ children }: ConfigNode): Iterable<readonly [path: string, node: ConfigNode]> {
	const counts = new Map<string, number>();
	for (const node of children) {
		const count = counts.get(node.name) ?? 0;
		counts.set(node.name, count + 1);
		yield [count === 0 ? node.name : `${node.name}[${count}]`, node];
	}
}

/** Reads the files again that have changed. */
export class DefinitionReader {
	readonly #files: DefinitionFiles;
	readonly #log: Log;
	readonly #known = new Map<string, { readonly time: number; readonly definitions: readonly FileDefinition[] }>();
	/** Why files cannot be read. Each reason is told only once. */
	readonly #problems = new Map<string, string>();

	constructor(files: DefinitionFiles, log: Log) {
		this.#files = files;
		this.#log = log;
	}

	/** All dictionaries by name, or nothing if no file has changed since the last call. */
	read(): ReadonlyMap<string, FileDefinition> | undefined {
		let hasChanged = false;
		const paths = new Set(this.#files.paths());
		for (const path of this.#known.keys()) {
			if (paths.has(path)) continue;
			this.#known.delete(path);
			hasChanged = true;
		}
		for (const path of paths) if (this.#readFile(path)) hasChanged = true;
		return hasChanged ? this.#collect() : undefined;
	}

	/** Returns true if there is something new. A file that cannot be read has no dictionaries any more. */
	#readFile(path: string): boolean {
		const time = this.#files.modified(path);
		const known = this.#known.get(path);
		if (time === undefined || time === known?.time) return false;
		try {
			const definitions = [...this.#definitionsIn(path, this.#files.read(path))];
			this.#known.set(path, { time, definitions });
			this.#problems.delete(path);
			return true;
		} catch (error) {
			const reason = toDbError(error).display();
			if (this.#problems.get(path) !== reason) this.#log("error", `Failed to load config file '${path}': ${reason}`);
			this.#problems.set(path, reason);
			return this.#known.delete(path);
		}
	}

	*#definitionsIn(file: string, root: ConfigNode): Iterable<FileDefinition> {
		for (const [path, node] of placed(root)) {
			if (/^(comment|include_from)/.test(path)) continue;
			if (!path.startsWith("dictionary")) {
				this.#log("warning", `${file}: file contains unknown node '${path}', expected 'dictionary'`);
				continue;
			}
			const definition = identify(file, path, node);
			if (definition.name !== "") yield definition;
			else this.#log("warning", `${file}: node '${path}' defines external dictionary with an empty name. It's not allowed`);
		}
	}

	#collect(): ReadonlyMap<string, FileDefinition> {
		const found = new Map<string, FileDefinition>();
		for (const { definitions } of this.#known.values()) {
			for (const definition of definitions) {
				const { name, file } = definition;
				const other = found.get(name);
				if (!other) found.set(name, definition);
				else {
					const where = other.file === file ? `twice in the same file '${file}'` : `both in file '${other.file}' and '${file}'`;
					this.#log("warning", `external dictionary '${name}' is found ${where}`);
				}
			}
		}
		return found;
	}
}
