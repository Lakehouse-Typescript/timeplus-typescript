import type { ColumnBuilder, Value } from "../columns/index.ts";
import { type ByteString, bytesToString, decodeUtf8, encodeUtf8, stringToBytes } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { maxDay, minDay } from "../common/days.ts";
import { DbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import { type FormatSettings, formatSettingsFrom, getSerialization } from "../serialization/index.ts";
import type {
	ArrayType,
	DataType,
	DateTime64Type,
	EnumType,
	IntegerType,
	LowCardinalityType,
	MapType,
	NullableType,
	TupleType,
} from "../types/index.ts";

const settings: FormatSettings = (() => {
	const values = new Settings();
	// Also takes what `Date.prototype.toISOString` gives.
	values.set("date_time_input_format", "best_effort");
	return formatSettingsFrom(values);
})();

const DAY = 86_400_000;

/** Adds one value of JavaScript to a column. */
export type Append = (builder: ColumnBuilder, value: unknown) => void;

function kindOf(value: unknown): string {
	if (value === null) return "null";
	return typeof value === "object" ? (value.constructor?.name ?? "object") : typeof value;
}

function refuse(value: unknown, type: DataType): never {
	const shown = typeof value === "string" ? JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value) : String(value);
	const text = typeof value === "object" || typeof value === "function" ? "" : ` ${shown}`;
	throw new DbError("TYPE_MISMATCH", encodeUtf8(`A value of the type ${type.name} cannot be made of the ${kindOf(value)}${text}`));
}

/** JSON in which numbers of any size and times can stand. */
export function jsonText(value: unknown): string {
	switch (typeof value) {
		case "bigint":
			return String(value);
		case "object": {
			if (value === null) return "null";
			if (value instanceof Date) return JSON.stringify(value.toISOString().replace("T", " ").replace("Z", ""));
			if (Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))) {
				return `[${Array.from(value as unknown[], (item) => jsonText(item ?? null)).join(",")}]`;
			}
			const entries = value instanceof Map ? Array.from(value) : Object.entries(value);
			const members = entries
				.filter(([, item]) => item !== undefined)
				.map(([name, item]) => `${JSON.stringify(String(name))}:${jsonText(item)}`);
			return `{${members.join(",")}}`;
		}
		case "string":
		case "number":
		case "boolean":
			return JSON.stringify(value);
		default:
			throw new DbError("TYPE_MISMATCH", `A ${typeof value} cannot stand in a document`);
	}
}

/** Reads the value from its text, as SQL and the text formats have it. */
function readText(type: DataType, mode: "plain" | "json" = "plain"): (builder: ColumnBuilder, text: string) => void {
	const serialization = getSerialization(type);
	return (builder, text) => {
		const reader = new ByteReader(stringToBytes(encodeUtf8(text)));
		serialization.readText(mode, reader, builder, settings);
		if (!reader.atEnd) refuse(text, type);
	};
}

function appendInteger(type: IntegerType): Append {
	const { bits, signed, isBig } = type;
	const low = signed ? -(2n ** BigInt(bits - 1)) : 0n;
	const high = signed ? 2n ** BigInt(bits - 1) - 1n : 2n ** BigInt(bits) - 1n;
	const [least, greatest] = [Number(low), Number(high)];
	return (builder, value) => {
		if (!isBig && typeof value === "number" && Number.isInteger(value) && value >= least && value <= greatest) {
			builder.append(value);
			return;
		}
		let whole: bigint;
		if (typeof value === "bigint") whole = value;
		else if (typeof value === "boolean") whole = value ? 1n : 0n;
		else if (typeof value === "number" && Number.isInteger(value)) whole = BigInt(value);
		else if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) whole = BigInt(value.trim().replace(/^\+/, ""));
		else return refuse(value, type);
		if (whole < low || whole > high) refuse(value, type);
		builder.append(isBig ? whole : Number(whole));
	};
}

/** The value inside of a column that is made of it, for the types that hold others. */
function valueOf(type: DataType): (value: unknown) => Value {
	const append = appenderOf(type);
	const builder = type.builder(1);
	return (value) => {
		append(builder, value);
		return builder.finish().get(0);
	};
}

function listOf(value: unknown, type: DataType): unknown[] {
	if (Array.isArray(value)) return value;
	if (value === null || typeof value !== "object" || !(Symbol.iterator in value)) return refuse(value, type);
	return [...(value as Iterable<unknown>)];
}

/** Class getters can supply fields. Built-in Object methods are not input values. */
export function memberOf(value: object, name: string): unknown {
	if (Object.hasOwn(Object.prototype, name) && !Object.hasOwn(value, name)) return undefined;
	return (value as Record<string, unknown>)[name];
}

function appendTuple(type: TupleType): Append {
	const parts = type.elements.map(valueOf);
	const names = type.names.map(decodeUtf8);
	return (builder, value) => {
		if (value !== null && typeof value === "object" && !(Symbol.iterator in value)) {
			builder.append(
				parts.map((part, i) => {
					const item = memberOf(value, names[i]!);
					return item === undefined ? type.elements[i]!.defaultValue() : part(item);
				}),
			);
			return;
		}
		const items = listOf(value, type);
		if (items.length !== parts.length) refuse(value, type);
		builder.append(parts.map((part, i) => part(items[i])));
	};
}

function appendMap(type: MapType): Append {
	const key = valueOf(type.key);
	const item = valueOf(type.value);
	return (builder, value) => {
		if (value === null || typeof value !== "object") return refuse(value, type);
		const entries = value instanceof Map ? Array.from(value) : Object.entries(value);
		builder.append(entries.map(([name, one]) => [key(name), item(one)]));
	};
}

/** Whether `null` and `undefined` can be a value of the type. */
export const takesNull = (type: DataType): boolean =>
	type.id === "nullable" ||
	type.id === "variant" ||
	type.id === "dynamic" ||
	type.id === "nothing" ||
	(type.id === "low_cardinality" && takesNull((type as LowCardinalityType).nested));

/** How values become rows of a column. Text in the form that SQL reads is taken for all types. */
export function appenderOf(type: DataType): Append {
	const text = readText(type);
	/** For types whose values are text in JavaScript too. */
	const fromText: Append = (builder, value) => {
		if (typeof value === "string") text(builder, value);
		else if (typeof value === "number" || typeof value === "bigint") text(builder, String(value));
		else refuse(value, type);
	};
	const fromTime = (convert: (milliseconds: number) => Value | undefined): Append => {
		return (builder, value) => {
			if (!(value instanceof Date)) return fromText(builder, value);
			const time = value.getTime();
			if (Number.isNaN(time)) refuse(value, type);
			// Typed arrays wrap out-of-range values into unrelated dates.
			const ticks = convert(time);
			if (ticks === undefined) refuse(value, type);
			builder.append(ticks);
		};
	};
	switch (type.id) {
		case "uint8":
		case "uint16":
		case "uint32":
		case "uint64":
		case "uint128":
		case "uint256":
		case "int8":
		case "int16":
		case "int32":
		case "int64":
		case "int128":
		case "int256":
			return appendInteger(type as IntegerType);
		case "float32":
		case "float64":
			return (builder, value) => {
				if (typeof value === "number") builder.append(value);
				else if (typeof value === "bigint" || typeof value === "boolean") builder.append(Number(value));
				else fromText(builder, value);
			};
		case "bool":
			return (builder, value) => {
				if (typeof value === "boolean") builder.append(value ? 1 : 0);
				else fromText(builder, value);
			};
		case "string":
		case "fixed_string":
			return (builder, value) => {
				let bytes: ByteString;
				if (typeof value === "string") bytes = encodeUtf8(value);
				else if (value instanceof Uint8Array) bytes = bytesToString(value);
				else if (typeof value === "object" && !(value instanceof Date)) bytes = encodeUtf8(jsonText(value));
				else if (value instanceof Date) bytes = value.toISOString();
				else bytes = String(value);
				if (type.id === "string") builder.append(bytes);
				else getSerialization(type).readText("plain", new ByteReader(stringToBytes(bytes)), builder, settings);
			};
		case "date":
			return fromTime((time) => (time >= 0 && time < 2 ** 16 * DAY ? Math.floor(time / DAY) : undefined));
		case "date32":
			return fromTime((time) => (time >= minDay * DAY && time < (maxDay + 1) * DAY ? Math.floor(time / DAY) : undefined));
		case "datetime":
			return fromTime((time) => (time >= 0 && time < 2 ** 32 * 1000 ? Math.floor(time / 1000) : undefined));
		case "datetime64": {
			const { scale } = type as DateTime64Type;
			const up = 10n ** BigInt(Math.max(scale - 3, 0));
			const down = 10 ** Math.max(3 - scale, 0);
			return fromTime((time) => {
				const ticks = BigInt(Math.floor(time / down)) * up;
				return BigInt.asIntN(64, ticks) === ticks ? ticks : undefined;
			});
		}
		case "enum8":
		case "enum16":
			return (builder, value) => {
				const number = typeof value === "string" ? (type as EnumType).find(encodeUtf8(value)) : Number(value);
				if (number === undefined || (type as EnumType).findName(number) === undefined) return refuse(value, type);
				builder.append(number);
			};
		case "interval":
			return (builder, value) => {
				if (typeof value !== "bigint" && !Number.isInteger(value)) refuse(value, type);
				builder.append(BigInt(value as number));
			};
		case "array": {
			const item = valueOf((type as ArrayType).nested);
			return (builder, value) => builder.append(listOf(value, type).map(item));
		}
		case "tuple":
			return appendTuple(type as TupleType);
		case "map":
			return appendMap(type as MapType);
		case "nullable": {
			const inner = valueOf((type as NullableType).nested);
			return (builder, value) => builder.append(value === null || value === undefined ? null : inner(value));
		}
		case "low_cardinality": {
			const inner = valueOf((type as LowCardinalityType).nested);
			return (builder, value) => builder.append(inner(value));
		}
		case "variant":
		case "dynamic":
		case "json": {
			const json = readText(type, "json");
			return (builder, value) => {
				if ((value === null || value === undefined) && type.id !== "json") builder.append(null);
				else json(builder, type.id === "json" && typeof value === "string" ? value : jsonText(value));
			};
		}
		case "aggregate_function":
			return (builder, value) => {
				if (!(value instanceof Uint8Array)) return refuse(value, type);
				getSerialization(type).readBinary(new ByteReader(value), builder, settings);
			};
		default:
			return fromText;
	}
}
