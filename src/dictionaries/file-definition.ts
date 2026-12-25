import { DbError } from "../common/errors.ts";
import type { ConfigNode } from "../server/config/node.ts";
import type { TableId } from "../storage/table.ts";
import { parseType } from "../types/index.ts";
import { Options } from "./config.ts";
import type { DictionaryConfig, DictionaryDescription } from "./definition.ts";
import { hasLayout } from "./layouts/registry.ts";
import { checkSourceExists } from "./sources/registry.ts";
import { type AttributeDefinition, DictionaryStructure, type SpecialColumn, type StructureDefinition } from "./structure.ts";

/** An element `<dictionary>` in a file. */
export interface FileDefinition {
	/** What it is loaded under: its uuid, or its name with the database if it says one. */
	readonly name: string;
	readonly id: TableId;
	readonly comment: string;
	readonly file: string;
	/** The place in the file, as messages have it. */
	readonly path: string;
	readonly node: ConfigNode;
}

/** What a dictionary is loaded under. */
export const loadedName = ({ database, name, uuid }: TableId): string => uuid ?? (database ? `${database}.${name}` : name);

/** Reads who a dictionary is. Throws if it has no name. */
export function identify(file: string, path: string, node: ConfigNode): FileDefinition {
	const options = Options.ofNode(path, node);
	const uuid = options.text("uuid", "");
	const [name, database] = [options.text("name", uuid ? "" : undefined), options.text("database", "")];
	const id: TableId = { database, name, ...(uuid && { uuid }) };
	return { name: name || uuid ? loadedName(id) : "", id, comment: options.text("comment", ""), file, path, node };
}

const bad = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);

/** A name with an expression. */
function readSpecial(options: Options): Omit<SpecialColumn, "type"> {
	const [name, expression] = [options.text("name", ""), options.text("expression", "")];
	if (name === "" && expression !== "") throw bad(`Element ${options.path}.name is empty`);
	return { name, expression };
}

function readRange(structure: Options): StructureDefinition["range"] {
	const [min, max] = ["range_min", "range_max"].map((name) => {
		if (!structure.has(name)) return undefined;
		const options = structure.part(name);
		return { ...readSpecial(options), type: parseType(options.text("type", "date")) };
	});
	if (min && max) return { min, max };
	if (!min && !max) return undefined;
	throw bad("Dictionary structure should have both 'range_min' and 'range_max' either specified or not.");
}

const attributeKeys = new Set(["name", "type", "expression", "null_value", "hierarchical", "bidirectional", "injective", "is_object_id"]);

/** All elements whose names begin with `attribute`, without the ends of the range. */
function readAttributes(parent: Options, range: StructureDefinition["range"], isKey: boolean): AttributeDefinition[] {
	return parent.groups("attribute").flatMap((options) => {
		const unknown = options.names.find((name) => !attributeKeys.has(name));
		if (unknown !== undefined) throw bad(`Unknown key '${unknown}' inside attribute section`);
		const name = options.text("name");
		if (name === range?.min.name || name === range?.max.name) return [];
		const type = parseType(options.text("type"));
		if (name === "") throw bad("Properties 'name' and 'type' of an attribute cannot be empty");
		return {
			...{ name, type },
			expression: options.text("expression", ""),
			nullValue: isKey ? "" : options.text("null_value"),
			hierarchical: options.flag("hierarchical", false),
			bidirectional: options.flag("bidirectional", false),
			injective: options.flag("injective", false),
		};
	});
}

function readStructure(options: Options, name: string): DictionaryStructure {
	const structure = options.part("structure");
	const [hasId, hasKey] = [structure.has("id"), structure.has("key")];
	if (hasId && hasKey) throw bad("Only one of 'id' and 'key' should be specified");
	if (!hasId && !hasKey) throw bad("Dictionary structure should specify either 'id' or 'key'");
	const id = hasId ? readSpecial(structure.part("id")) : undefined;
	if (id?.name === "") throw bad("'id' cannot be empty");
	const key = hasKey ? readAttributes(structure.part("key"), undefined, true) : undefined;
	if (key?.length === 0) throw bad("Empty 'key' supplied");
	const range = readRange(structure);
	const attributes = readAttributes(structure, range, false);
	const keyIsReadable = options.part("layout").part("ip_trie").flag("access_to_key_from_attributes", false);
	return new DictionaryStructure({ id, key, range, attributes, keyIsReadable }, name);
}

const settingsOf = (options: Options): Map<string, string> => {
	const settings = options.part("settings");
	return new Map(settings.names.map((name) => [name, settings.text(name)]));
};

function readLifetime(options: Options): Pick<DictionaryConfig, "lifetime" | "hasLifetime"> {
	const lifetime = options.part("lifetime");
	const hasMin = lifetime.has("min");
	const min = hasMin ? lifetime.number("min") : options.number("lifetime", 0);
	return { lifetime: { min, max: hasMin ? lifetime.number("max") : min }, hasLifetime: hasMin || lifetime.has("max") };
}

/** What a file says about a dictionary. */
export class FileDescription implements DictionaryDescription {
	readonly #definition: FileDefinition;
	readonly #options: Options;
	#structure: DictionaryStructure | undefined;
	#config: DictionaryConfig | undefined;

	constructor(definition: FileDefinition) {
		this.#definition = definition;
		this.#options = Options.ofNode(definition.path, definition.node);
	}

	get structure(): DictionaryStructure {
		this.#structure ??= readStructure(this.#options, this.#definition.id.name);
		return this.#structure;
	}

	get config(): DictionaryConfig {
		this.#config ??= this.#read();
		return this.#config;
	}

	#read(): DictionaryConfig {
		const { name, id } = this.#definition;
		const options = this.#options;
		const [layouts, sources] = [options.part("layout"), options.part("source")];
		const excessive = (what: string): DbError => new DbError("EXCESSIVE_ELEMENT_IN_CONFIG", `${name}: element dictionary.${what}`);
		const [layout] = layouts.names;
		if (layout === undefined || layouts.names.length > 1) throw excessive("layout should have exactly one child element");
		const { structure } = this;
		const [first, second] = sources.names;
		if (first === undefined || sources.names.length > 2) throw excessive("source should have one or two child elements");
		const source = first === "settings" ? (second ?? first) : first;
		checkSourceExists(source, name);
		if (!hasLayout(layout)) throw new DbError("UNKNOWN_ELEMENT_IN_CONFIG", `${name}: unknown dictionary layout type: ${layout}`);
		return {
			name,
			database: id.database,
			structure,
			layout,
			layoutOptions: layouts.part(layout),
			source,
			sourceOptions: sources.part(source),
			sourceSettings: settingsOf(sources),
			settings: settingsOf(options),
			...readLifetime(options),
			needsRows: options.flag("require_nonempty", false),
			isTrusted: true,
		};
	}
}
