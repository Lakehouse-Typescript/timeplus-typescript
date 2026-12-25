import { type ByteString, stringToBytes } from "../../common/bstr.ts";
import { avroError } from "./errors.ts";
import { type Entity, parseJson, showEntity, showNumber, unescapeText } from "./json.ts";

/** Schemas of Avro: their JSON, and the types that it stands for. */

export const primitives = ["string", "bytes", "int", "long", "float", "double", "boolean", "null"] as const;
export type AvroType = (typeof primitives)[number] | "record" | "enum" | "array" | "map" | "union" | "fixed" | "symbolic";

export interface LogicalType {
	readonly name: string;
	/** Of decimals. */
	readonly precision: number;
	readonly scale: number;
}

/** A type with a name can stand in its own fields; those have the type `symbolic`, with the named type as `target`. */
export interface AvroNode {
	readonly type: AvroType;
	name: AvroName | undefined;
	/** The types of fields, branches or items. A map has that of its keys and that of its values. */
	leaves: AvroNode[];
	/** The names of fields or symbols. */
	names: ByteString[];
	/** Of values of the type `fixed`. */
	size: number;
	logical: LogicalType | undefined;
	doc: ByteString;
	/** The default values of fields. */
	defaults: (Default | undefined)[];
	target: AvroNode | undefined;
}

interface Default {
	/** Without `symbolic`. */
	readonly node: AvroNode;
	readonly value: Entity;
	readonly items: readonly Default[];
}

export class AvroName {
	readonly space: ByteString;
	readonly simple: ByteString;

	constructor(space: ByteString, simple: ByteString) {
		this.space = space;
		this.simple = simple;
		if (space !== "" && (space.startsWith(".") || space.endsWith(".") || /[^A-Za-z0-9_.$]/.test(space))) {
			throw avroError(`Invalid namespace: ${space}`);
		}
		if (!/^[A-Za-z0-9_]+$/.test(simple)) throw avroError(`Invalid name: ${simple}`);
	}

	static parse(name: ByteString): AvroName {
		const dot = name.lastIndexOf(".");
		return dot < 0 ? new AvroName("", name) : new AvroName(name.slice(0, dot), name.slice(dot + 1));
	}

	get full(): ByteString {
		return this.space === "" ? this.simple : `${this.space}.${this.simple}`;
	}
}

export function newNode(type: AvroType, parts: Partial<Omit<AvroNode, "type">> = {}): AvroNode {
	const none = { name: undefined, leaves: [], names: [], size: 0, logical: undefined, doc: "", defaults: [], target: undefined };
	return { type, ...none, ...parts };
}

export const arrayOf = (items: AvroNode): AvroNode => newNode("array", { leaves: [items] });
export const mapOf = (values: AvroNode): AvroNode => newNode("map", { leaves: [newNode("string"), values] });
export const logicalOf = (name: string, precision = 0, scale = 0): LogicalType => ({ name, precision, scale });

/** The type itself behind a name. */
export const resolved = (node: AvroNode): AvroNode => (node.type === "symbolic" ? node.target! : node);

/** The place of the null in a union of it and one other type. */
export function nullBranch(node: AvroNode): 0 | 1 | undefined {
	if (node.type !== "union" || node.leaves.length !== 2) return undefined;
	if (node.leaves[0]!.type === "null") return 0;
	return node.leaves[1]!.type === "null" ? 1 : undefined;
}

type ObjectEntity = Extract<Entity, { kind: "object" }>;
type Symbols = Map<ByteString, AvroNode>;

const kindNames: Readonly<Record<string, string>> = { string: "string", array: "array", long: "long" };

function fieldOf<K extends "string" | "array" | "long">(entity: ObjectEntity, name: string, kind: K): Extract<Entity, { kind: K }> {
	const value = anyFieldOf(entity, name);
	if (value.kind !== kind) throw avroError(`Json field "${name}" is not a ${kindNames[kind]}: ${showEntity(value)}`);
	return value as Extract<Entity, { kind: K }>;
}

function anyFieldOf(entity: ObjectEntity, name: string): Entity {
	const value = entity.fields.get(name);
	if (!value) throw avroError(`Missing Json field "${name}": ${showEntity(entity)}`);
	return value;
}

const textOf = (entity: ObjectEntity, name: string): ByteString => unescapeText(fieldOf(entity, name, "string").raw);
const docOf = (entity: ObjectEntity): ByteString => (entity.fields.has("doc") ? textOf(entity, "doc").replaceAll('\\"', '"') : "");

function nameOf(entity: ObjectEntity, space: ByteString): AvroName {
	const name = textOf(entity, "name");
	if (name.includes(".")) return AvroName.parse(name);
	return new AvroName(entity.fields.has("namespace") ? textOf(entity, "namespace") : space, name);
}

const logicalNames: ReadonlySet<string> = new Set([
	"date",
	"time-millis",
	"time-micros",
	"timestamp-millis",
	"timestamp-micros",
	"duration",
	"uuid",
	"map",
]);

/** The types that a logical type can stand on. */
const logicalBases: Readonly<Record<string, AvroType>> = {
	date: "int",
	"time-millis": "int",
	"time-micros": "long",
	"timestamp-millis": "long",
	"timestamp-micros": "long",
	uuid: "string",
};

/** Those that are wrong count as absent. */
function logicalTypeOf(entity: ObjectEntity, { type, size }: AvroNode): LogicalType | undefined {
	const name = entity.fields.get("logicalType");
	if (name?.kind !== "string") return undefined;
	const text = unescapeText(name.raw);
	if (text !== "decimal") {
		const isFitting = text === "duration" ? type === "fixed" && size === 12 : (logicalBases[text] ?? type) === type;
		return logicalNames.has(text) && isFitting ? logicalOf(text) : undefined;
	}
	const precision = entity.fields.get("precision");
	const scale = entity.fields.get("scale");
	if (precision?.kind !== "long" || (scale && scale.kind !== "long")) return undefined;
	const logical = logicalOf(text, Number(BigInt.asIntN(32, precision.value)), Number(BigInt.asIntN(32, scale?.value ?? 0n)));
	if (logical.precision <= 0 || logical.scale < 0 || logical.scale > logical.precision) return undefined;
	if (type === "fixed") return logical.precision <= Math.floor(Math.log10(2) * (8 * size - 1)) ? logical : undefined;
	return type === "bytes" ? logical : undefined;
}

function primitiveOf(name: string): AvroNode | undefined {
	return (primitives as readonly string[]).includes(name) ? newNode(name as AvroType) : undefined;
}

function makeNode(entity: Entity, symbols: Symbols, space: ByteString): AvroNode {
	switch (entity.kind) {
		case "string": {
			const text = unescapeText(entity.raw);
			const primitive = primitiveOf(text);
			if (primitive) return primitive;
			const name = text.includes(".") ? AvroName.parse(text) : new AvroName(space, text);
			const target = symbols.get(name.full);
			if (!target) throw avroError(`Unknown type: ${name.full}`);
			return newNode("symbolic", { name, target });
		}
		case "array":
			return newNode("union", { leaves: entity.items.map((item) => makeNode(item, symbols, space)) });
		case "object": {
			const node = makeDefined(entity, symbols, space);
			node.logical = logicalTypeOf(entity, node);
			return node;
		}
		default:
			throw avroError(`Invalid Avro type: ${showEntity(entity)}`);
	}
}

function makeDefined(entity: ObjectEntity, symbols: Symbols, space: ByteString): AvroNode {
	const type = textOf(entity, "type");
	switch (type) {
		case "record":
		case "error": {
			const name = nameOf(entity, space);
			const node = newNode("record", { name });
			symbols.set(name.full, node);
			node.doc = docOf(entity);
			const names: ByteString[] = [];
			const leaves: AvroNode[] = [];
			const defaults: (Default | undefined)[] = [];
			for (const field of fieldOf(entity, "fields", "array").items) {
				if (field.kind !== "object") throw avroError(`Invalid type. Expected "object" actual ${field.kind}`);
				names.push(textOf(field, "name"));
				const leaf = makeNode(anyFieldOf(field, "type"), symbols, name.space);
				if (field.fields.has("doc")) leaf.doc = docOf(field);
				leaves.push(leaf);
				const value = field.fields.get("default");
				defaults.push(value && makeDefault(leaf, value));
			}
			checkUnique(names, "field");
			return Object.assign(node, { names, leaves, defaults });
		}
		case "enum": {
			const name = nameOf(entity, space);
			const names = fieldOf(entity, "symbols", "array").items.map((symbol) => {
				if (symbol.kind !== "string") throw avroError(`Enum symbol not a string: ${showEntity(symbol)}`);
				return unescapeText(symbol.raw);
			});
			checkUnique(names, "enum");
			const node = newNode("enum", { name, names, doc: docOf(entity) });
			symbols.set(name.full, node);
			return node;
		}
		case "fixed": {
			const name = nameOf(entity, space);
			const size = Number(BigInt.asIntN(32, fieldOf(entity, "size", "long").value));
			if (size <= 0) throw avroError(`Size for fixed is not positive: ${showEntity(entity)}`);
			const node = newNode("fixed", { name, size, doc: docOf(entity) });
			symbols.set(name.full, node);
			return node;
		}
		case "array":
			return Object.assign(arrayOf(makeNode(anyFieldOf(entity, "items"), symbols, space)), { doc: docOf(entity) });
		case "map":
			return Object.assign(mapOf(makeNode(anyFieldOf(entity, "values"), symbols, space)), { doc: docOf(entity) });
		default: {
			const primitive = primitiveOf(type);
			if (!primitive) throw avroError(`Unknown type definition: ${showEntity(entity)}`);
			return primitive;
		}
	}
}

export function checkUnique(names: readonly ByteString[], what: string): void {
	const seen = new Set<ByteString>();
	for (const name of names) {
		if (seen.has(name)) throw avroError(`Cannot add duplicate ${what}: ${name}`);
		seen.add(name);
	}
}

const entityNames: Readonly<Record<Entity["kind"], string>> = {
	null: "null",
	bool: "bool",
	long: "long",
	double: "double",
	string: "string",
	array: "array",
	object: "object",
};

/** The JSON that the default value of a type has to be. */
const kindsOfDefaults: Readonly<Partial<Record<AvroType, Entity["kind"]>>> = {
	string: "string",
	bytes: "string",
	int: "long",
	long: "long",
	float: "double",
	double: "double",
	boolean: "bool",
	null: "null",
	record: "object",
	enum: "string",
	array: "array",
	map: "object",
	fixed: "string",
};

function makeDefault(named: AvroNode, value: Entity): Default {
	const node = resolved(named);
	const { type, leaves } = node;
	if (type === "union") return { node, value, items: [makeDefault(leaves[0]!, value)] };
	const kind = kindsOfDefaults[type]!;
	if (value.kind !== kind && !(kind === "double" && value.kind === "long")) {
		throw avroError(
			`Unexpected type for default value: Expected ${entityNames[kind]}, but found ${entityNames[value.kind]} in line ${value.line}`,
		);
	}
	let items: Default[] = [];
	if (value.kind === "array") items = value.items.map((item) => makeDefault(leaves[0]!, item));
	else if (value.kind === "object") {
		if (type === "map") items = sortedFields(value).map(([, item]) => makeDefault(leaves[1]!, item));
		else {
			items = node.names.map((name, i) => {
				const item = value.fields.get(name);
				if (!item) throw avroError(`No value found in default for ${name}`);
				return makeDefault(leaves[i]!, item);
			});
		}
	} else if (value.kind === "string") {
		const text = unescapeText(value.raw, type === "bytes" || type === "fixed");
		if (type === "enum" && !node.names.includes(text)) throw avroError("No such symbol");
	}
	return { node, value, items };
}

const sortedFields = ({ fields }: ObjectEntity): [ByteString, Entity][] => [...fields].sort(([a], [b]) => (a < b ? -1 : 1));

/** Checks a schema, and puts names where a type stands again that was defined before. */
function validate(node: AvroNode, symbols: Symbols): boolean {
	if (!isValid(node)) throw avroError(`Schema is invalid, due to bad node of type ${node.type}`);
	if (node.name) {
		const { full } = node.name;
		const found = symbols.has(full);
		if (node.type === "symbolic") {
			if (!found) throw avroError(`Symbolic name "${full}" is unknown`);
			return node.target !== undefined;
		}
		if (found) return false;
		symbols.set(full, node);
	}
	for (const [i, leaf] of node.leaves.entries()) {
		if (!validate(leaf, symbols)) node.leaves[i] = newNode("symbolic", { name: leaf.name, target: symbols.get(leaf.name!.full) });
	}
	return true;
}

function isValid({ type, names, leaves }: AvroNode): boolean {
	if (type === "enum") return names.length > 0;
	if (type !== "union") return true;
	const branches = leaves.map((leaf) => {
		if (leaf.type === "union") throw avroError("This type does not have attribute");
		return leaf.name?.full ?? leaf.type;
	});
	return leaves.length > 0 && new Set(branches).size === leaves.length;
}

export function validSchema(root: AvroNode): AvroNode {
	validate(root, new Map());
	return root;
}

/** Reads a schema. */
export function parseSchema(json: ByteString): AvroNode {
	return validSchema(makeNode(parseJson(json), new Map(), ""));
}

// Schemas as text

const escapesOfJson: Readonly<Record<string, string>> = { "\b": "\\b", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\f": "\f" };
const unicode = (code: number): string => `\\u${code.toString(16).padStart(4, "0")}`;
const escaped = (text: ByteString): string =>
	text.replace(
		/[^ !#-.0-[\]-~\x80-\xff]/g,
		(letter) => escapesOfJson[letter] ?? (/[\\"/]/.test(letter) ? `\\${letter}` : unicode(letter.charCodeAt(0))),
	);

const indent = (depth: number): string => "    ".repeat(depth);

function logicalText({ name, precision, scale }: LogicalType): string {
	return `"logicalType": "${name}"${name === "decimal" ? `, "precision": ${precision}, "scale": ${scale}` : ""}`;
}

/** The JSON of a type as the library writes it, which is not always right. */
export function nodeToJson(node: AvroNode, depth = 0): ByteString {
	const { type, name, leaves, names, logical, doc } = node;
	const inner = indent(depth + 1);
	const docLine = doc === "" ? "" : `${inner}"doc": "${escaped(doc)}",\n`;
	const nameLines = name ? `${name.space === "" ? "" : `${inner}"namespace": "${name.space}",\n`}${inner}"name": "${name.simple}",\n` : "";
	const end = `${indent(depth)}}`;
	switch (type) {
		case "symbolic":
			return `"${name!.full}"${doc === "" ? "" : `,\n${indent(depth)}"doc": "${escaped(doc)}"`}`;
		case "record": {
			const fields = leaves.map((leaf, i) => {
				const value = node.defaults[i];
				const isShown = value && (value.node.type === "union" || value.node.type !== "null");
				const at = indent(depth + 3);
				const lines = [`${at}"name": "${names[i]}"`, `${at}"type": ${nodeToJson(leaf, depth + 3)}`];
				if (isShown) lines.push(`${at}"default": ${defaultToJson(value, depth + 3)}`);
				return `\n${indent(depth + 2)}{\n${lines.join(",\n")}\n${indent(depth + 2)}}`;
			});
			return `{\n${inner}"type": "record",\n${nameLines}${docLine}${inner}"fields": [${fields.join(",")}\n${inner}]\n${end}`;
		}
		case "enum": {
			const symbols = names.map((symbol) => `${indent(depth + 2)}"${symbol}"`);
			return `{\n${inner}"type": "enum",\n${docLine}${nameLines}${inner}"symbols": [\n${symbols.join(",\n")}\n${inner}]\n${end}`;
		}
		case "array": {
			const logicalLine = logical ? `${inner}${logicalText(logical)},\n` : "";
			return `{\n${inner}"type": "array",\n${docLine}${logicalLine}${inner}"items": ${nodeToJson(leaves[0]!, depth + 1)}\n${end}`;
		}
		case "map":
			return `{\n${inner}"type": "map",\n${docLine}${inner}"values": ${nodeToJson(leaves[1]!, depth + 1)}\n${end}`;
		case "union":
			return `[\n${leaves.map((leaf) => inner + nodeToJson(leaf, depth + 1)).join(",\n")}\n${indent(depth)}]`;
		case "fixed": {
			const logicalLine = logical ? `,\n${inner}${logicalText(logical)}` : "";
			return `{\n${inner}"type": "fixed",\n${docLine}${nameLines}${inner}"size": ${node.size}${logicalLine}\n${end}`;
		}
		default: {
			const at = indent(depth);
			const text = logical ? `{\n${at}"type": "${type}",\n${at}${logicalText(logical)}\n}` : `"${type}"`;
			return doc === "" ? text : `${text},\n${at}"doc": "${escaped(doc)}"`;
		}
	}
}

function defaultToJson({ node, value, items }: Default, depth: number): string {
	switch (node.type) {
		case "union":
			return defaultToJson(items[0]!, depth);
		case "array":
		case "map":
		case "record": {
			const isList = node.type === "array";
			const [open, close] = isList ? ["[", "]"] : ["{", "}"];
			if (items.length === 0) return open + close;
			const names = node.type === "map" ? sortedFields(value as ObjectEntity).map(([name]) => name) : node.names;
			const lines = items.map((item, i) => `${indent(depth + 1)}${isList ? "" : `"${names[i]}": `}${defaultToJson(item, depth + 1)}`);
			return `${open}\n${lines.join(",\n")}\n${indent(depth)}${close}`;
		}
		case "bytes":
		case "fixed": {
			const bytes = stringToBytes(unescapeText((value as Extract<Entity, { kind: "string" }>).raw, true));
			return `"${Array.from(bytes, unicode).join("")}"`;
		}
		case "string":
		case "enum": {
			const text = unescapeText((value as Extract<Entity, { kind: "string" }>).raw);
			return `"${node.type === "enum" ? text : escaped(text)}"`;
		}
		case "int":
			return String(BigInt.asIntN(32, (value as Extract<Entity, { kind: "long" }>).value));
		case "float":
		case "double": {
			const number = Number((value as Extract<Entity, { kind: "long" | "double" }>).value);
			return showNumber(node.type === "float" ? Math.fround(number) : number, 6);
		}
		default:
			return showEntity(value);
	}
}

/** Takes out the white space between the parts of a schema, for the head of files. */
export function compactJson(json: ByteString): ByteString {
	const zero = json.indexOf("\0");
	return (zero < 0 ? json : json.slice(0, zero)).replace(/"(?:[^"\\]|\\.)*"|\s+/gs, (part) => (part.startsWith('"') ? part : ""));
}
