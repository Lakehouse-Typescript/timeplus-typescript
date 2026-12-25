import type { Column } from "../../columns/index.ts";

/** The types of Apache Arrow, in which Arrow, Parquet and ORC describe their columns. */

export type TimeUnit = "s" | "ms" | "us" | "ns";

/** Digits behind the second of a unit. */
export const unitScale: Readonly<Record<TimeUnit, number>> = { s: 0, ms: 3, us: 6, ns: 9 };
export const timeUnits: readonly TimeUnit[] = ["s", "ms", "us", "ns"];

export type SimpleId =
	| "null"
	| "bool"
	| "int8"
	| "int16"
	| "int32"
	| "int64"
	| "uint8"
	| "uint16"
	| "uint32"
	| "uint64"
	| "halffloat"
	| "float"
	| "double"
	| "utf8"
	| "binary"
	| "large_utf8"
	| "large_binary"
	| "binary_view"
	| "utf8_view"
	| "date32"
	| "date64"
	| "month_interval"
	| "day_time_interval"
	| "month_day_nano_interval";

export interface ArrowField {
	readonly name: string;
	readonly type: ArrowType;
	readonly nullable: boolean;
}

export type ArrowType =
	| { readonly id: SimpleId }
	| { readonly id: "fixed_size_binary"; readonly width: number }
	| { readonly id: "timestamp"; readonly unit: TimeUnit; readonly timeZone: string }
	| { readonly id: "time32" | "time64" | "duration"; readonly unit: TimeUnit }
	| { readonly id: "decimal" | "decimal256"; readonly precision: number; readonly scale: number }
	| { readonly id: "list" | "large_list" | "list_view" | "large_list_view"; readonly item: ArrowField }
	| { readonly id: "fixed_size_list"; readonly item: ArrowField; readonly length: number }
	| { readonly id: "struct"; readonly fields: readonly ArrowField[] }
	/** The entries are structs of a key and a value. */
	| { readonly id: "map"; readonly item: ArrowField; readonly keysSorted?: boolean }
	| { readonly id: "dictionary"; readonly index: ArrowType; readonly value: ArrowType; readonly ordered?: boolean }
	| { readonly id: "sparse_union" | "dense_union"; readonly fields: readonly ArrowField[]; readonly codes: readonly number[] }
	/** The fields are the ends of runs and their values. */
	| { readonly id: "run_end_encoded"; readonly fields: readonly ArrowField[] };

export type ArrowId = ArrowType["id"];

const simple = <T extends SimpleId>(id: T): { readonly id: T } => ({ id });

export const arrow = {
	null: simple("null"),
	bool: simple("bool"),
	int8: simple("int8"),
	int16: simple("int16"),
	int32: simple("int32"),
	int64: simple("int64"),
	uint8: simple("uint8"),
	uint16: simple("uint16"),
	uint32: simple("uint32"),
	uint64: simple("uint64"),
	float: simple("float"),
	double: simple("double"),
	utf8: simple("utf8"),
	binary: simple("binary"),
	date32: simple("date32"),
	date64: simple("date64"),
	fixedBinary: (width: number): ArrowType => ({ id: "fixed_size_binary", width }),
	timestamp: (unit: TimeUnit, timeZone = ""): ArrowType => ({ id: "timestamp", unit, timeZone }),
	decimal: (precision: number, scale: number): ArrowType => ({ id: precision > 38 ? "decimal256" : "decimal", precision, scale }),
	list: (item: ArrowField): ArrowType => ({ id: "list", item }),
	struct: (fields: readonly ArrowField[]): ArrowType => ({ id: "struct", fields }),
	map: (item: ArrowField): ArrowType => ({ id: "map", item }),
};

export function arrowField(name: string, type: ArrowType, nullable: boolean): ArrowField {
	return { name, type, nullable };
}

/**
 * Values of an Arrow type. What a null row holds besides is of no meaning.
 * Decimals are held in the narrowest column that has room for their precision.
 */
export interface ArrowArray {
	readonly type: ArrowType;
	readonly length: number;
	/** 1 for the rows that are null. */
	readonly nulls?: Uint8Array | undefined;
	/** Of types without parts. */
	readonly values?: Column;
	/** Of lists and maps: where the entries of each row start and end. */
	readonly offsets?: Uint32Array;
	/** The entries of lists, or the fields of structs. */
	readonly children?: readonly ArrowArray[];
	/** The numbers of the rows in the dictionary. */
	readonly indexes?: Int32Array | Uint32Array;
	readonly dictionary?: ArrowArray;
}

/** A piece of a table: arrays of one length with their names. */
export interface ArrowBatch {
	readonly rows: number;
	readonly fields: readonly ArrowField[];
	/** Gives a column by its place. Only those that a query needs are asked for. */
	readonly array: (column: number) => ArrowArray;
}

const signs: Readonly<Record<TimeUnit, string>> = { s: "s", ms: "ms", us: "us", ns: "ns" };

/** A type as Arrow writes it in messages. */
export function describeArrow(type: ArrowType): string {
	switch (type.id) {
		case "utf8":
			return "string";
		case "large_utf8":
			return "large_string";
		case "utf8_view":
			return "string_view";
		case "date32":
			return "date32[day]";
		case "date64":
			return "date64[ms]";
		case "fixed_size_binary":
			return `fixed_size_binary[${type.width}]`;
		case "timestamp":
			return `timestamp[${signs[type.unit]}${type.timeZone ? `, tz=${type.timeZone}` : ""}]`;
		case "time32":
		case "time64":
		case "duration":
			return `${type.id}[${signs[type.unit]}]`;
		case "decimal":
			return `decimal128(${type.precision}, ${type.scale})`;
		case "decimal256":
			return `decimal256(${type.precision}, ${type.scale})`;
		case "list":
		case "large_list":
		case "list_view":
		case "large_list_view":
			return `${type.id}<${describeField(type.item)}>`;
		case "fixed_size_list":
			return `fixed_size_list<${describeField(type.item)}>[${type.length}]`;
		case "run_end_encoded":
			return `${type.id}<${type.fields.map((field) => `${field.name}: ${describeArrow(field.type)}`).join(", ")}>`;
		case "struct":
			return `struct<${type.fields.map(describeField).join(", ")}>`;
		case "map": {
			const [key, value] = (type.item.type as { fields: readonly ArrowField[] }).fields;
			const nameOf = (field: ArrowField, usual: string): string => (field.name === usual ? "" : ` ('${field.name}')`);
			const written = (field: ArrowField | undefined, usual: string): string =>
				field ? `${describeArrow(field.type)}${nameOf(field, usual)}` : "";
			const sorted = type.keysSorted ? ", keys_sorted" : "";
			return `map<${written(key, "key")}, ${written(value, "value")}${sorted}${nameOf(type.item, "entries")}>`;
		}
		case "dictionary":
			return `dictionary<values=${describeArrow(type.value)}, indices=${describeArrow(type.index)}, ordered=${type.ordered ? 1 : 0}>`;
		default:
			return type.id;
	}
}

export function describeField({ name, type, nullable }: ArrowField): string {
	return `${name}: ${describeArrow(type)}${nullable ? "" : " not null"}`;
}

/** The names of types in messages about types that are not supported. */
export function arrowTypeName(type: ArrowType): string {
	return type.id === "dictionary" ? "dictionary" : type.id;
}
