import type { Column } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { parseValue } from "../interpreter/convert-value.ts";
import {
	type DataType,
	isDateTime,
	isDateTime64,
	isDecimal,
	isEnum,
	isFloat,
	isInteger,
	isLowCardinality,
	isNullable,
	makeNullable,
	removeNullable,
	types,
} from "../types/index.ts";

/** An attribute as it is written in `CREATE DICTIONARY`. */
export interface AttributeDefinition {
	readonly name: string;
	readonly type: DataType;
	/** The text of `DEFAULT`; empty for the default value of the type. */
	readonly nullValue: string;
	/** What the source computes for the attribute; empty for a column of the same name. */
	readonly expression: string;
	readonly hierarchical: boolean;
	readonly bidirectional: boolean;
	readonly injective: boolean;
}

export interface DictionaryAttribute extends Omit<AttributeDefinition, "nullValue"> {
	/** One row with the value for keys that are not there. */
	readonly nullValue: Column;
}

/** A column that is not an attribute: the number that a simple dictionary has as its key, or an end of a range. */
export interface SpecialColumn {
	readonly name: string;
	readonly type: DataType;
	readonly expression: string;
}

export interface StructureDefinition {
	/** The key of a simple dictionary. */
	readonly id?: Omit<SpecialColumn, "type"> | undefined;
	/** The key of a complex dictionary. */
	readonly key?: readonly AttributeDefinition[] | undefined;
	readonly range?: { readonly min: SpecialColumn; readonly max: SpecialColumn } | undefined;
	/** All that is not part of the key. */
	readonly attributes: readonly AttributeDefinition[];
	/** Attributes can be read from the key too. */
	readonly keyIsReadable?: boolean;
}

const plainNames: Readonly<Record<string, string>> = {
	date: "UInt16",
	date32: "Int32",
	datetime: "UInt32",
	datetime64: "DateTime64",
	uuid: "UUID",
	ipv4: "IPv4",
	ipv6: "IPv6",
	bool: "UInt8",
};

/** How Proton names the type of the values that it keeps for an attribute. */
const valueTypeName = ({ id }: DataType): string => plainNames[id] ?? id.replace(/^(ui|[a-z])/, (start) => start.toUpperCase());

const attributeTypes = new Set(["string", "uuid", "ipv4", "ipv6", "date", "date32", "datetime", "datetime64", "bool", "array"]);

const canBeAttribute = (type: DataType): boolean => isInteger(type) || isFloat(type) || isDecimal(type) || attributeTypes.has(type.id);

const canBeRange = (type: DataType): boolean =>
	[isInteger, isFloat, isDecimal, isEnum, isDateTime, isDateTime64].some((test) => test(type)) ||
	["bool", "date", "date32"].includes(type.id);

function readNullValue({ name, type, nullValue }: AttributeDefinition, dictionary: string): Column {
	if (nullValue === "") return type.defaults(1);
	try {
		return type.columnOf([parseValue(nullValue, type)]);
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		throw error.addMessage(`While parsing null_value for attribute with name ${name} in dictionary ${dictionary}`);
	}
}

function readAttributes(
	definitions: readonly AttributeDefinition[],
	dictionary: string,
	{ range, isKey = false }: { range?: StructureDefinition["range"]; isKey?: boolean },
): DictionaryAttribute[] {
	const attributes: DictionaryAttribute[] = [];
	for (const definition of definitions) {
		const { name, type, hierarchical, bidirectional } = definition;
		if (name === range?.min.name || name === range?.max.name) continue;
		if (attributes.some((other) => other.name === name)) {
			throw new DbError("BAD_ARGUMENTS", `Dictionary attributes names must be unique. Attribute name ${name} is not unique`);
		}
		const plain = removeNullable(type);
		if (!canBeAttribute(plain))
			throw new DbError("UNKNOWN_TYPE", `Unknown type ${(isLowCardinality(type) ? type : plain).name} for dictionary attribute`);
		const nullValue = isKey ? type.defaults(1) : readNullValue(definition, dictionary);
		if (hierarchical && attributes.some((other) => other.hierarchical)) {
			throw new DbError("BAD_ARGUMENTS", "Only one hierarchical attribute supported");
		}
		if (bidirectional && !hierarchical) {
			throw new DbError("BAD_ARGUMENTS", "Bidirectional can only be applied to hierarchical attributes");
		}
		attributes.push({ ...definition, nullValue });
	}
	return attributes;
}

function checkRange({ min, max }: NonNullable<StructureDefinition["range"]>): void {
	if (!min.type.equals(max.type)) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`Dictionary structure 'range_min' and 'range_max' should have same type, 'range_min' type: ${min.type.name},'range_max' type: ${max.type.name}`,
		);
	}
	if (canBeRange(min.type)) return;
	throw new DbError(
		"BAD_ARGUMENTS",
		`Dictionary structure type of 'range_min' and 'range_max' should be an integer, float, decimal, date, date32, datetime, datetime64, or enum. Actual 'range_min' and 'range_max' type is ${min.type.name}`,
	);
}

/** The key, the attributes and the range of a dictionary. */
export class DictionaryStructure {
	/** The key, if it is a number of 64 bits. */
	readonly id: StructureDefinition["id"];
	/** The parts of any other key. */
	readonly key: readonly DictionaryAttribute[] | undefined;
	readonly range: StructureDefinition["range"];
	readonly attributes: readonly DictionaryAttribute[];
	/** The source has to compute something. */
	readonly hasExpressions: boolean;
	/** The attribute with the key of the parent. */
	readonly hierarchy: DictionaryAttribute | undefined;
	/** The key can be asked for like an attribute. */
	readonly keyIsReadable: boolean;
	readonly #byName: ReadonlyMap<string, number>;

	/** `name` is that of the dictionary, for messages. */
	constructor(definition: StructureDefinition, name: string) {
		const { id, key, range, attributes, keyIsReadable = false } = definition;
		this.id = id;
		this.key = id ? undefined : readAttributes(key ?? [], name, { isKey: true });
		this.range = range;
		if (range) checkRange(range);
		this.attributes = readAttributes(attributes, name, { range });
		this.#byName = new Map(this.attributes.map((attribute, i) => [attribute.name, i]));
		this.hierarchy = this.attributes.find(({ hierarchical }) => hierarchical);
		if (this.hierarchy) {
			const type = removeNullable(this.hierarchy.type);
			if (id && type.id !== "uint64") {
				const message = `Hierarchical attribute type for dictionary with simple key must be uint64. Actual ${valueTypeName(type)}`;
				throw new DbError("TYPE_MISMATCH", message);
			}
			if (key) throw new DbError("BAD_ARGUMENTS", "Dictionary with complex key does not support hierarchy");
		}
		this.keyIsReadable = keyIsReadable;
		const computed = [id, range?.min, range?.max, ...(this.key ?? []), ...this.attributes];
		this.hasExpressions = computed.some((column) => column !== undefined && column.expression !== "");
	}

	/** The types that keys have in a lookup. */
	get keyTypes(): readonly DataType[] {
		return this.id ? [types.uint64] : this.key!.map(({ type }) => type);
	}

	get keyNames(): readonly string[] {
		return this.id ? [this.id.name] : this.key!.map(({ name }) => name);
	}

	/** `uint64`, or the types of the parts in brackets. */
	get keyDescription(): string {
		return this.id ? "uint64" : `(${this.key!.map(({ type }) => type.name).join(", ")})`;
	}

	/** Position of an attribute, or -1. */
	indexOf(name: string): number {
		return this.#byName.get(name) ?? -1;
	}

	attribute(name: string): DictionaryAttribute {
		const index = this.indexOf(name);
		if (index >= 0) return this.attributes[index]!;
		if (!this.keyIsReadable) throw new DbError("BAD_ARGUMENTS", `No such attribute '${name}'`);
		const part = this.key!.find((one) => one.name === name);
		if (part) return part;
		throw new DbError("BAD_ARGUMENTS", `No such attribute '${name}' in keys`);
	}

	/** Throws unless a lookup has keys of just these types. */
	checkKeyTypes(found: readonly DataType[]): void {
		const expected = this.keyTypes;
		if (found.length !== expected.length) {
			throw new DbError("TYPE_MISMATCH", `Key structure does not match, expected ${this.keyDescription}`);
		}
		for (const [i, type] of expected.entries()) {
			if (type.name === found[i]!.name) continue;
			const message = `Key type for complex key at position ${i} does not match, expected ${type.name}, found ${found[i]!.name}`;
			throw new DbError("TYPE_MISMATCH", message);
		}
	}

	/** What the source has to give: the key, the ends of the range and the attributes. */
	get sourceHeader(): Header {
		const { range } = this;
		return [
			...this.keyHeader,
			...(range ? [range.min, range.max].map(({ name, type }) => ({ name, type: makeNullable(type) })) : []),
			...this.attributes.map(({ name, type }) => ({ name, type })),
		];
	}

	get keyHeader(): Header {
		return this.keyTypes.map((type, i) => ({ name: this.keyNames[i]!, type }));
	}

	/** The columns that a query sees. */
	get tableHeader(): Header {
		const { range } = this;
		const first = this.id ? this.keyHeader : [];
		const key = this.id ? [] : this.keyHeader;
		const header = [...first, ...(range ? [range.min, range.max].map(({ name, type }) => ({ name, type })) : []), ...key];
		return [...header, ...this.attributes.filter(({ name }) => !header.some((column) => column.name === name))];
	}
}

/** Whether null can stand in an attribute. */
export const holdsNulls = ({ type }: DictionaryAttribute): boolean => isNullable(type);
