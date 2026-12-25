import { ArrowError, invalid, libraryError } from "../arrow/errors.ts";
import { type ArrowField, type ArrowType, arrow, arrowField, type TimeUnit } from "../arrow/types.ts";
import {
	type ConvertedType,
	convertedTypes,
	type LogicalType,
	OPTIONAL,
	type PhysicalType,
	physicalTypes,
	REPEATED,
	REQUIRED,
	type SchemaElement,
	type TimeType,
} from "./metadata.ts";

/** Turns the schema of a Parquet file, which is a list of nested fields, into fields of Arrow with their levels. */

/** What a logical type or an old converted type says about a field. */
type Meaning =
	| { readonly kind: "none" | "string" | "map" | "list" | "enum" | "date" | "interval" | "null" | "json" | "bson" | "uuid" | "float16" }
	| { readonly kind: "decimal"; readonly precision: number; readonly scale: number }
	| { readonly kind: "time" | "timestamp"; readonly unit: TimeUnit | undefined; readonly isUtc: boolean; readonly isConverted: boolean }
	| { readonly kind: "int"; readonly width: number; readonly isSigned: boolean };

/** A column of the file. */
export interface Leaf {
	readonly index: number;
	/** The names from the top to the column, with points between them. */
	readonly path: string;
	readonly physical: PhysicalType;
	/** The size of values of `FIXED_LEN_BYTE_ARRAY`. */
	readonly width: number;
	readonly maxDefinition: number;
	readonly maxRepetition: number;
}

interface SchemaNode {
	readonly name: string;
	readonly repetition: number;
	readonly meaning: Meaning;
	readonly children: readonly SchemaNode[] | undefined;
	readonly leaf: Leaf | undefined;
}

export interface FileSchema {
	readonly fields: readonly SchemaNode[];
	readonly leaves: readonly Leaf[];
}

/** From which levels on a field has a value, and where its lists begin. */
export interface Levels {
	readonly definition: number;
	readonly repetition: number;
	/** The definition level from which on the innermost list around the field has an entry. */
	readonly ancestor: number;
}

export interface SchemaField {
	readonly field: ArrowField;
	readonly levels: Levels;
	readonly children: readonly SchemaField[];
	readonly leaf?: Leaf;
}

const fail = (text: string): never => {
	throw libraryError("parquet::ParquetException", text);
};

const converted: Readonly<Record<ConvertedType, Meaning>> = {
	UTF8: { kind: "string" },
	MAP: { kind: "map" },
	MAP_KEY_VALUE: { kind: "map" },
	LIST: { kind: "list" },
	ENUM: { kind: "enum" },
	DECIMAL: { kind: "decimal", precision: 0, scale: 0 },
	DATE: { kind: "date" },
	TIME_MILLIS: { kind: "time", unit: "ms", isUtc: true, isConverted: true },
	TIME_MICROS: { kind: "time", unit: "us", isUtc: true, isConverted: true },
	TIMESTAMP_MILLIS: { kind: "timestamp", unit: "ms", isUtc: true, isConverted: true },
	TIMESTAMP_MICROS: { kind: "timestamp", unit: "us", isUtc: true, isConverted: true },
	UINT_8: { kind: "int", width: 8, isSigned: false },
	UINT_16: { kind: "int", width: 16, isSigned: false },
	UINT_32: { kind: "int", width: 32, isSigned: false },
	UINT_64: { kind: "int", width: 64, isSigned: false },
	INT_8: { kind: "int", width: 8, isSigned: true },
	INT_16: { kind: "int", width: 16, isSigned: true },
	INT_32: { kind: "int", width: 32, isSigned: true },
	INT_64: { kind: "int", width: 64, isSigned: true },
	JSON: { kind: "json" },
	BSON: { kind: "bson" },
	INTERVAL: { kind: "interval" },
};

/** The physical types that the converted types can stand on. */
const convertedOn: Partial<Record<ConvertedType, PhysicalType>> = {
	UTF8: "BYTE_ARRAY",
	JSON: "BYTE_ARRAY",
	BSON: "BYTE_ARRAY",
	ENUM: "BYTE_ARRAY",
	DATE: "INT32",
	TIME_MILLIS: "INT32",
	UINT_8: "INT32",
	UINT_16: "INT32",
	UINT_32: "INT32",
	INT_8: "INT32",
	INT_16: "INT32",
	INT_32: "INT32",
	TIME_MICROS: "INT64",
	TIMESTAMP_MILLIS: "INT64",
	TIMESTAMP_MICROS: "INT64",
	UINT_64: "INT64",
	INT_64: "INT64",
};

function fromConverted(type: ConvertedType, element: SchemaElement, physical: PhysicalType | undefined): Meaning {
	if (physical !== undefined) {
		const wanted = convertedOn[type];
		if (wanted && wanted !== physical) fail(`${type} can only annotate ${wanted}${wanted === "BYTE_ARRAY" ? " fields" : ""}`);
		if (type === "INTERVAL" && (physical !== "FIXED_LEN_BYTE_ARRAY" || element.typeLength !== 12)) {
			fail("INTERVAL can only annotate FIXED_LEN_BYTE_ARRAY(12)");
		}
		if (type === "MAP" || type === "MAP_KEY_VALUE" || type === "LIST") fail(`${type} cannot be applied to a primitive type`);
	}
	if (type !== "DECIMAL") return converted[type];
	const { precision = 0, scale = 0 } = element;
	if (physical !== "INT32" && physical !== "INT64" && physical !== "BYTE_ARRAY" && physical !== "FIXED_LEN_BYTE_ARRAY") {
		fail("DECIMAL can only annotate INT32, INT64, BYTE_ARRAY, and FIXED");
	}
	if (precision <= 0) fail(`Invalid DECIMAL precision: ${precision}. Precision must be a number between 1 and 38 inclusive`);
	if (scale < 0) fail(`Invalid DECIMAL scale: ${scale}. Scale must be a number between 0 and precision inclusive`);
	if (scale > precision) fail(`Invalid DECIMAL scale ${scale} cannot be greater than precision ${precision}`);
	return { kind: "decimal", precision, scale };
}

function timeMeaning(kind: "time" | "timestamp", { isAdjustedToUtc = false, unit = {} }: TimeType): Meaning {
	return {
		kind,
		unit: unit.millis ? "ms" : unit.micros ? "us" : unit.nanos ? "ns" : undefined,
		isUtc: isAdjustedToUtc,
		isConverted: false,
	};
}

function fromLogical(type: LogicalType): Meaning {
	const { decimal, time, timestamp, integer } = type;
	if (type.string) return { kind: "string" };
	if (type.map) return { kind: "map" };
	if (type.list) return { kind: "list" };
	if (type.enum) return { kind: "enum" };
	if (decimal) return { kind: "decimal", precision: decimal.precision ?? 0, scale: decimal.scale ?? 0 };
	if (type.date) return { kind: "date" };
	if (time) return timeMeaning("time", time);
	if (timestamp) return timeMeaning("timestamp", timestamp);
	if (integer) return { kind: "int", width: integer.bitWidth ?? 0, isSigned: integer.isSigned ?? false };
	if (type.unknown) return { kind: "null" };
	if (type.json) return { kind: "json" };
	if (type.bson) return { kind: "bson" };
	if (type.uuid) return { kind: "uuid" };
	if (type.float16) return { kind: "float16" };
	return fail("Metadata contains Thrift LogicalType that is not recognized");
}

const unitNames: Readonly<Record<TimeUnit, string>> = { s: "seconds", ms: "milliseconds", us: "microseconds", ns: "nanoseconds" };
const kindNames: Partial<Record<Meaning["kind"], string>> = { none: "None", null: "Null", json: "JSON", bson: "BSON", uuid: "UUID" };

function describe(meaning: Meaning): string {
	switch (meaning.kind) {
		case "decimal":
			return `Decimal(precision=${meaning.precision}, scale=${meaning.scale})`;
		case "int":
			return `Int(bitWidth=${meaning.width}, isSigned=${meaning.isSigned})`;
		case "time":
		case "timestamp": {
			const { kind, isUtc, isConverted, unit } = meaning;
			const start = `isAdjustedToUTC=${isUtc}, timeUnit=${unit ? unitNames[unit] : "unknown"}`;
			return kind === "time"
				? `Time(${start})`
				: `Timestamp(${start}, is_from_converted_type=${isConverted}, force_set_converted_type=false)`;
		}
		default:
			return kindNames[meaning.kind] ?? meaning.kind[0]!.toUpperCase() + meaning.kind.slice(1);
	}
}

/** Whether a logical type can stand on a physical one. */
function canStandOn(meaning: Meaning, physical: PhysicalType, width: number): boolean {
	switch (meaning.kind) {
		case "string":
		case "enum":
		case "json":
		case "bson":
			return physical === "BYTE_ARRAY";
		case "date":
			return physical === "INT32";
		case "interval":
			return physical === "FIXED_LEN_BYTE_ARRAY" && width === 12;
		case "uuid":
			return physical === "FIXED_LEN_BYTE_ARRAY" && width === 16;
		case "float16":
			return physical === "FIXED_LEN_BYTE_ARRAY" && width === 2;
		case "int":
			return (physical === "INT32" && meaning.width <= 32) || (physical === "INT64" && meaning.width === 64);
		case "time":
			return (physical === "INT32" && meaning.unit === "ms") || (physical === "INT64" && (meaning.unit === "us" || meaning.unit === "ns"));
		case "timestamp":
			return physical === "INT64";
		case "decimal": {
			const { precision } = meaning;
			if (physical === "INT32") return precision >= 1 && precision <= 9;
			if (physical === "INT64") return precision >= 1 && precision <= 18;
			if (physical === "BYTE_ARRAY") return true;
			return physical === "FIXED_LEN_BYTE_ARRAY" && width > 0 && precision <= Math.floor(Math.log10(2) * (8 * width - 1));
		}
		default:
			return true;
	}
}

/** Reads the tree of fields that a list of elements describes. */
export function readSchema(elements: readonly SchemaElement[]): FileSchema {
	const leaves: Leaf[] = [];
	let position = 0;

	const next = (path: string, definition: number, repetition: number, isRoot: boolean): SchemaNode => {
		const element = elements[position++];
		if (!element) return fail("Malformed schema: not enough elements");
		const { name = "", childCount = 0, typeLength = 0, logicalType } = element;
		const repeated = element.repetition ?? REQUIRED;
		const convertedType = element.convertedType === undefined ? undefined : convertedTypes[element.convertedType];
		const own = isRoot ? "" : path === "" ? name : `${path}.${name}`;
		const maxDefinition = definition + (!isRoot && repeated !== REQUIRED ? 1 : 0);
		const maxRepetition = repetition + (!isRoot && repeated === REPEATED ? 1 : 0);
		if (childCount === 0 && element.type !== undefined) {
			const physical = physicalTypes[element.type];
			if (!physical) return fail(`Invalid physical column type: ${element.type}`);
			let meaning: Meaning = { kind: "none" };
			if (logicalType) {
				meaning = fromLogical(logicalType);
				if (meaning.kind === "list" || meaning.kind === "map")
					fail(`Nested logical type ${describe(meaning)} cannot be applied to non-group node`);
				if (!canStandOn(meaning, physical, typeLength)) fail(`${describe(meaning)} cannot be applied to primitive type ${physical}`);
			} else if (convertedType) meaning = fromConverted(convertedType, element, physical);
			if (physical === "FIXED_LEN_BYTE_ARRAY" && typeLength <= 0) fail(`Invalid FIXED_LEN_BYTE_ARRAY length: ${typeLength}`);
			const leaf: Leaf = { index: leaves.length, path: own, physical, width: typeLength, maxDefinition, maxRepetition };
			leaves.push(leaf);
			return { name, repetition: repeated, meaning, children: undefined, leaf };
		}
		let meaning: Meaning = { kind: "none" };
		if (logicalType) meaning = fromLogical(logicalType);
		else if (convertedType) meaning = converted[convertedType];
		if (meaning.kind !== "none" && meaning.kind !== "list" && meaning.kind !== "map") {
			fail(`Logical type ${describe(meaning)} cannot be applied to group node`);
		}
		const children: SchemaNode[] = [];
		for (let i = 0; i < childCount; i++) children.push(next(own, maxDefinition, maxRepetition, false));
		return { name, repetition: repeated, meaning, children, leaf: undefined };
	};

	if (elements.length === 0) fail("Empty file schema (no root)");
	const root = next("", 0, 0, true);
	return { fields: root.children ?? [], leaves };
}

const notAnnotating = (meaning: Meaning, physical: string): never => {
	throw new ArrowError("Type error", `${describe(meaning)} cannot annotate physical type ${physical}`);
};
const unhandled = (meaning: Meaning, place: string): never => {
	throw new ArrowError(
		"NotImplemented",
		`Unhandled logical ${place.startsWith(" for INT") ? "type" : "logical_type"} ${describe(meaning)}${place}`,
	);
};

function typeOf({ meaning, leaf }: SchemaNode): ArrowType {
	const { physical, width } = leaf!;
	if (meaning.kind === "null") return arrow.null;
	switch (physical) {
		case "BOOLEAN":
			return arrow.bool;
		case "FLOAT":
			return arrow.float;
		case "DOUBLE":
			return arrow.double;
		case "INT96":
			return arrow.timestamp("ns");
		case "INT32":
		case "INT64": {
			const isLong = physical === "INT64";
			if (meaning.kind === "none") return isLong ? arrow.int64 : arrow.int32;
			if (meaning.kind === "decimal") return arrow.decimal(meaning.precision, meaning.scale);
			if (meaning.kind === "date" && !isLong) return arrow.date32;
			if (meaning.kind === "int") {
				const { width: bits, isSigned } = meaning;
				if (isLong ? bits !== 64 : bits !== 8 && bits !== 16 && bits !== 32) return notAnnotating(meaning, isLong ? "Int64" : "Int32");
				return arrow[`${isSigned ? "" : "u"}int${bits as 8 | 16 | 32 | 64}`];
			}
			if (meaning.kind === "time") {
				if (!meaning.unit || (meaning.unit === "ms") === isLong) return notAnnotating(meaning, isLong ? "Time64" : "Time32");
				return { id: isLong ? "time64" : "time32", unit: meaning.unit };
			}
			if (meaning.kind === "timestamp" && isLong) {
				if (!meaning.unit) throw new ArrowError("Type error", `Unrecognized time unit in timestamp logical_type: ${describe(meaning)}`);
				return arrow.timestamp(meaning.unit, meaning.isUtc ? "UTC" : "");
			}
			return unhandled(meaning, ` for ${physical}`);
		}
		case "BYTE_ARRAY":
			if (meaning.kind === "string") return arrow.utf8;
			if (meaning.kind === "decimal") return arrow.decimal(meaning.precision, meaning.scale);
			if (meaning.kind === "none" || meaning.kind === "enum" || meaning.kind === "json" || meaning.kind === "bson") return arrow.binary;
			return unhandled(meaning, " for binary array");
		default:
			if (meaning.kind === "decimal") return arrow.decimal(meaning.precision, meaning.scale);
			if (meaning.kind === "float16") return { id: "halffloat" };
			if (meaning.kind === "none" || meaning.kind === "interval" || meaning.kind === "uuid") return arrow.fixedBinary(width);
			return unhandled(meaning, " for fixed-length binary array");
	}
}

const optional = (levels: Levels, node: SchemaNode): Levels =>
	node.repetition === OPTIONAL ? { ...levels, definition: levels.definition + 1 } : levels;

/** Inside of a repeated field. */
const inside = ({ definition, repetition }: Levels): Levels => ({
	definition: definition + 1,
	repetition: repetition + 1,
	ancestor: definition + 1,
});

const leafField = (node: SchemaNode, levels: Levels, nullable: boolean): SchemaField => ({
	field: arrowField(node.name, typeOf(node), nullable),
	levels,
	children: [],
	leaf: node.leaf!,
});

/** A list with the entries that `child` describes. `levels` are those inside of the list. */
const listField = (name: string, nullable: boolean, child: SchemaField, levels: Levels, outer: Levels): SchemaField => ({
	field: arrowField(name, arrow.list(child.field), nullable),
	levels: { ...levels, ancestor: outer.ancestor },
	children: [child],
});

function structField(node: SchemaNode, levels: Levels): SchemaField {
	const children = node.children!.map((child) => toField(child, levels));
	return { field: arrowField(node.name, arrow.struct(children.map(({ field }) => field)), node.repetition === OPTIONAL), levels, children };
}

const hasStructName = (name: string): boolean => name === "array" || name.endsWith("_tuple");

function fromList(node: SchemaNode, outer: Levels): SchemaField {
	if (node.children!.length !== 1) throw invalid("LIST-annotated groups must have a single child.");
	if (node.repetition === REPEATED) throw invalid("LIST-annotated groups must not be repeated.");
	const own = optional(outer, node);
	const list = node.children![0]!;
	if (list.repetition !== REPEATED) throw invalid("Non-repeated nodes in a LIST-annotated group are not supported.");
	const levels = inside(own);
	let child: SchemaField;
	if (!list.children) child = leafField(list, levels, false);
	else if (list.children.length === 1 && !hasStructName(list.name)) child = toField(list.children[0]!, levels);
	else child = structField(list, levels);
	return listField(node.name, node.repetition === OPTIONAL, child, levels, own);
}

function fromMap(node: SchemaNode, outer: Levels): SchemaField {
	if (node.children!.length !== 1) throw invalid("MAP-annotated groups must have a single child.");
	if (node.repetition === REPEATED) throw invalid("MAP-annotated groups must not be repeated.");
	const entry = node.children![0]!;
	if (entry.repetition !== REPEATED) throw invalid("Non-repeated key value in a MAP-annotated group are not supported.");
	if (!entry.children) throw invalid("Key-value node must be a group.");
	const { length } = entry.children;
	if (length !== 1 && length !== 2) throw invalid(`Key-value map node must have 1 or 2 child elements. Found: ${length}`);
	if (entry.children[0]!.repetition !== REQUIRED) throw invalid("Map keys must be annotated as required.");
	if (length === 1) return fromList(node, outer);
	const own = optional(outer, node);
	const levels = inside(own);
	const children = entry.children.map((child) => toField(child, levels));
	const pair: SchemaField = { field: arrowField(node.name, arrow.struct(children.map(({ field }) => field)), false), levels, children };
	return {
		field: arrowField(node.name, arrow.map(pair.field), node.repetition === OPTIONAL),
		levels: { ...levels, ancestor: own.ancestor },
		children: [pair],
	};
}

function toField(node: SchemaNode, outer: Levels): SchemaField {
	const isRepeated = node.repetition === REPEATED;
	if (!node.children) {
		if (!isRepeated) return leafField(node, optional(outer, node), node.repetition === OPTIONAL);
		const levels = inside(outer);
		return listField(node.name, false, leafField(node, levels, false), levels, outer);
	}
	if (node.meaning.kind === "list") return fromList(node, outer);
	if (node.meaning.kind === "map") return fromMap(node, outer);
	if (!isRepeated) return structField(node, optional(outer, node));
	const levels = inside(outer);
	return listField(node.name, false, structField(node, levels), levels, outer);
}

/** The columns of the file as Arrow has them. */
export function toArrowFields(schema: FileSchema): SchemaField[] {
	return schema.fields.map((node) => toField(node, { definition: 0, repetition: 0, ancestor: 0 }));
}
