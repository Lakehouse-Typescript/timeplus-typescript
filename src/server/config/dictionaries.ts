import { existsSync, readdirSync, statSync } from "node:fs";
import type { DefinitionFiles } from "../../dictionaries/definition-files.ts";
import { loadConfig } from "./load.ts";
import type { ConfigNode, Configuration } from "./node.ts";

/** Translates a name with `*`, `?` and `[…]`. */
function nameExpression(pattern: string): RegExp {
	const text = pattern.replace(/\\(.)|\[(!?)([^\]]*)\]|([*?])|([\s\S])/g, (_, escaped, not, set, wild, other) => {
		if (set !== undefined) return `[${not ? "^" : ""}${set.replace(/[\\^[]/g, "\\$&")}]`;
		if (wild) return wild === "*" ? ".*" : ".";
		return (escaped ?? other).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	});
	return new RegExp(`^${text}$`, "su");
}

/** Paths of the files that a path with patterns means, as long as the folders before them can be read. */
export function matchingFiles(pattern: string): string[] {
	let found = [pattern.startsWith("/") ? "/" : ""];
	for (const part of pattern.split("/").filter((one) => one !== "")) {
		const expression = /[*?[\\]/.test(part) && nameExpression(part);
		found = found.flatMap((start) => {
			const names = expression ? listFolder(start || ".").filter((name) => expression.test(name)) : [part];
			return names.map((name) => `${start}${name}/`).filter((path) => existsSync(path.slice(0, -1)));
		});
	}
	return found
		.map((path) => path.slice(0, -1))
		.filter((path) => path !== "" && statSync(path).isFile())
		.sort();
}

function listFolder(path: string): string[] {
	try {
		return readdirSync(path);
	} catch {
		return [];
	}
}

/** The files that a configuration names in `dictionaries_config`. Paths that do not begin with a slash start in the current folder. */
export class ConfiguredDictionaries implements DefinitionFiles {
	readonly #config: Configuration;

	constructor(config: Configuration) {
		this.#config = config;
	}

	paths(): readonly string[] {
		const found = this.#config.list("", "dictionaries_config").flatMap(matchingFiles);
		return [...new Set(found)].filter((path) => !/-preprocessed\.[^./]*$/.test(path));
	}

	modified(path: string): number | undefined {
		return statSync(path, { throwIfNoEntry: false })?.mtimeMs;
	}

	read(path: string): ConfigNode {
		return loadConfig(path);
	}
}
