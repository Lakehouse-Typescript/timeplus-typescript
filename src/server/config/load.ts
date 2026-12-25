import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { DbError } from "../../common/errors.ts";
import { type ConfigNode, cloneConfigNode, nodeAt } from "./node.ts";
import { parseXml } from "./xml.ts";
import { parseYaml } from "./yaml.ts";

/** Reads a configuration file together with the files in the folder beside it, and puts values from elsewhere into it. */

const isYaml = (path: string): boolean => /\.ya?ml$/i.test(path);
const substitutions = ["incl", "from_env", "from_zk"] as const;

function readOne(path: string): ConfigNode {
	const text = readFileSync(path, "utf8");
	return isYaml(path) ? parseYaml(text, path) : parseXml(text, path);
}

/** Elements with the same identity are merged: the name and the attributes that do not steer the merge. */
function identity({ name, attributes }: ConfigNode): string {
	const own = [...attributes].filter(
		([key]) => key !== "replace" && key !== "remove" && !(substitutions as readonly string[]).includes(key),
	);
	return JSON.stringify([name, ...own.sort(([a], [b]) => (a < b ? -1 : 1))]);
}

function withoutMarks(node: ConfigNode): ConfigNode {
	node.attributes.delete("replace");
	node.children = node.children.filter(({ attributes }) => !attributes.has("remove")).map(withoutMarks);
	return node;
}

/** Puts `added` over `base`. */
export function mergeConfig(base: ConfigNode, added: ConfigNode): void {
	const known = new Map<string, ConfigNode[]>();
	for (const child of base.children) known.set(identity(child), [...(known.get(identity(child)) ?? []), child]);
	if (added.text.trim() !== "" || base.text.trim() !== "") base.text = added.text;
	for (const child of added.children) {
		const old = known.get(identity(child))?.shift();
		const [removes, replaces] = [child.attributes.has("remove"), child.attributes.has("replace")];
		if (removes && replaces) {
			throw new DbError("CANNOT_LOAD_CONFIG", `both remove and replace attributes set for element <${child.name}>`);
		}
		if (!old) {
			if (!removes) base.children.push(withoutMarks(cloneConfigNode(child)));
		} else if (removes) base.children.splice(base.children.indexOf(old), 1);
		else if (replaces) base.children[base.children.indexOf(old)] = withoutMarks(cloneConfigNode(child));
		else {
			for (const [key, value] of child.attributes) old.attributes.set(key, value);
			mergeConfig(old, child);
		}
	}
}

/** Carries out `incl="…"` and `from_env="…"`. */
function substitute(node: ConfigNode, source: ConfigNode | undefined, environment: Readonly<Record<string, string | undefined>>): void {
	const children: ConfigNode[] = [];
	for (const child of node.children) {
		const used = substitutions.filter((key) => child.attributes.has(key));
		if (used.length > 1) {
			throw new DbError("CANNOT_LOAD_CONFIG", `More than one substitution attribute is set for element <${child.name}>`);
		}
		const isInclude = child.name === "include";
		const [kind] = used;
		if (isInclude && !kind) {
			throw new DbError("CANNOT_LOAD_CONFIG", "No substitution attributes set for element <include>, must have exactly one");
		}
		if (kind) {
			const name = child.attributes.get(kind)!;
			const value = environment[name];
			const found =
				kind === "incl" ? source && nodeAt(source, name) : value === undefined ? undefined : parseXml(`<from_env>${value}</from_env>`);
			if (!found) {
				if (child.attributes.has("optional") || isInclude) continue;
			} else if (isInclude) {
				const included = cloneConfigNode(found);
				substitute(included, source, environment);
				children.push(...included.children);
				continue;
			} else {
				if (child.attributes.has("replace")) {
					child.children = [];
					child.text = "";
				}
				const copy = cloneConfigNode(found);
				child.children.push(...copy.children);
				child.text += copy.text;
				for (const [key, given] of copy.attributes) child.attributes.set(key, given);
			}
			for (const key of [...substitutions, "replace"]) child.attributes.delete(key);
		}
		substitute(child, source, environment);
		children.push(child);
	}
	node.children = children;
}

/** The files that are put over a configuration file: those in `<name>.d` and in `conf.d` beside it. */
export function filesBeside(path: string): string[] {
	const folder = dirname(path);
	const name = basename(path, extname(path));
	return [...new Set([join(folder, `${name}.d`), join(folder, "conf.d")])]
		.filter((place) => existsSync(place) && statSync(place).isDirectory())
		.flatMap((place) => readdirSync(place).map((file) => join(place, file)))
		.filter((file) => /\.(xml|conf|ya?ml)$/i.test(file) && !basename(file).startsWith(".") && statSync(file).isFile())
		.sort();
}

/** The file from which values come that a configuration takes with `incl`. */
export function includedFile(config: ConfigNode, environment: Readonly<Record<string, string | undefined>> = process.env): string {
	const from = nodeAt(config, "include_from");
	const place = from?.attributes.has("from_env") ? environment[from.attributes.get("from_env")!] : from?.text.trim();
	return place || (existsSync("/etc/metrika.xml") ? "/etc/metrika.xml" : "");
}

/** Reads a configuration. `embedded` is used if there is no file at `path`. */
export function loadConfig(
	path: string,
	embedded?: string,
	environment: Readonly<Record<string, string | undefined>> = process.env,
): ConfigNode {
	let config: ConfigNode;
	if (existsSync(path)) config = readOne(path);
	else if (embedded !== undefined) config = parseXml(embedded, path);
	else throw new DbError("FILE_DOESNT_EXIST", `Configuration file ${path} doesn't exist`);
	for (const file of filesBeside(path)) {
		const added = readOne(file);
		if (added.name !== config.name) {
			throw new DbError(
				"CANNOT_LOAD_CONFIG",
				`Failed to merge config with '${file}': Root element doesn't have the corresponding root element as the config file. It must be <${config.name}>`,
			);
		}
		mergeConfig(config, added);
	}
	const includePath = includedFile(config, environment);
	substitute(config, includePath ? readOne(includePath) : undefined, environment);
	return config;
}
