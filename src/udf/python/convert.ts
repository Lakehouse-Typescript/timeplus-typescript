import {
	type Column,
	ColumnArray,
	type ColumnFixedString,
	ColumnLowCardinality,
	ColumnMap,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	type ColumnVariant,
	ColumnVector,
	type VectorKind,
} from "../../columns/index.ts";
import { decodeUtf8 } from "../../common/bstr.ts";
import { dayIndex, epochIndex, lastIndex, secondsPerDay, TimeZone } from "../../common/calendar.ts";
import {
	type ArrayType,
	type DataType,
	type DateTime64Type,
	type DateTimeType,
	type FixedStringType,
	getServerTimeZone,
	type LowCardinalityType,
	type MapType,
	type NullableType,
	parseType,
	type TupleType,
} from "../../types/index.ts";
import { paddedStrings } from "../strings.ts";
import { NO_ZONE, type PythonShape, type PythonWire } from "./wire.ts";

/** Between columns and what the kernel of Python functions takes and gives. */

/** How the module `array` of Python names the types of numbers. */
const codes: Readonly<Record<string, string>> = {
	uint8: "B",
	uint16: "H",
	uint32: "I",
	uint64: "Q",
	int8: "b",
	int16: "h",
	int32: "i",
	int64: "q",
	ipv4: "I",
};

/** What the messages call types that Python functions cannot take. */
function fieldName(column: Column, type: DataType): string {
	if (type.id === "enum8" || type.id === "enum16" || type.id === "interval") return "int64";
	if (type.id === "dynamic" || type.id === "variant") {
		const { types, discriminators } = column as ColumnVariant;
		const name = types[discriminators[0]!];
		if (name === undefined) return "null";
		const inner = parseType(name);
		if (inner.id.startsWith("int")) return /128|256/.test(inner.id) ? inner.id : "int64";
		return inner.id.startsWith("uint") && !/128|256/.test(inner.id) ? "uint64" : inner.id;
	}
	return type.id;
}

/** Offsets that start with 0, and the part of the data that they are for. */
function fromZero(offsets: Uint32Array): { offsets: Uint32Array; start: number; end: number } {
	const start = offsets[0]!;
	const end = offsets[offsets.length - 1]!;
	return { offsets: start === 0 ? offsets : offsets.map((offset) => offset - start), start, end };
}

function lengthsOf(offsets: Uint32Array): Uint32Array {
	const lengths = new Uint32Array(offsets.length - 1);
	for (let row = 0; row < lengths.length; row++) lengths[row] = offsets[row + 1]! - offsets[row]!;
	return lengths;
}

function offsetsOf(lengths: Uint32Array): Uint32Array {
	const offsets = new Uint32Array(lengths.length + 1);
	for (let row = 0, end = 0; row < lengths.length; row++) offsets[row + 1] = end += lengths[row]!;
	return offsets;
}

/** Times as the clock shows them. */
function clockTimes(column: ColumnVector, type: DateTimeType | DateTime64Type): PythonWire {
	const zone = TimeZone.get(type.timeZone);
	const { data, size } = column;
	const seconds = new Float64Array(size);
	const micros = new Int32Array(size);
	const ticks = type.id === "datetime64" ? 10n ** BigInt((type as DateTime64Type).scale) : undefined;
	for (let row = 0; row < size; row++) {
		let time = Number(data[row]!);
		if (ticks !== undefined) {
			const all = data[row] as bigint;
			let part = all % ticks;
			if (part < 0n) part += ticks;
			time = Number((all - part) / ticks);
			micros[row] = Number((part * 1_000_000n) / ticks);
		}
		if (time < zone.from || time >= zone.until) zone.seek(time);
		seconds[row] = time + zone.offset;
	}
	return {
		kind: "time",
		data: seconds,
		micros,
		zone: type.explicitTimeZone ? type.timeZone : "",
		zoneOffset: zone.epochOffset,
	};
}

export function toPython(column: Column, type: DataType): PythonWire {
	if (column instanceof ColumnLowCardinality) return toPython(column.decode(), (type as LowCardinalityType).nested);
	if (codes[type.id] || type.id === "float32" || type.id === "float64") return { kind: "number", data: (column as ColumnVector).data };
	switch (type.id) {
		case "bool":
			return { kind: "bool", data: (column as ColumnVector).data as Uint8Array };
		case "date":
		case "date32":
			return { kind: "days", data: Int32Array.from((column as ColumnVector).data as Int32Array) };
		case "datetime":
		case "datetime64":
			return clockTimes(column as ColumnVector, type as DateTimeType | DateTime64Type);
		case "string": {
			const { chars, offsets } = column as ColumnString;
			return { kind: "text", lengths: lengthsOf(offsets), chars: chars.subarray(offsets[0], offsets[offsets.length - 1]) };
		}
		case "fixed_string": {
			const { chars, width, size } = column as ColumnFixedString;
			return { kind: "text", lengths: new Uint32Array(size).fill(width), chars };
		}
		case "array": {
			const { offsets: given, data } = column as ColumnArray;
			const { offsets, start, end } = fromZero(given);
			return { kind: "array", offsets, data: toPython(data.slice(start, end), (type as ArrayType).nested) };
		}
		case "map": {
			const { offsets: given, keys, values } = column as ColumnMap;
			const { offsets, start, end } = fromZero(given);
			const { key, value } = type as MapType;
			return { kind: "map", offsets, keys: toPython(keys.slice(start, end), key), values: toPython(values.slice(start, end), value) };
		}
		case "nullable": {
			const { nested, nulls } = column as ColumnNullable;
			return { kind: "nullable", nulls, data: toPython(nested, (type as NullableType).nested) };
		}
		case "tuple": {
			const { elements, size } = column as ColumnTuple;
			return { kind: "tuple", elements: elements.map((element, i) => toPython(element, (type as TupleType).elements[i]!)), size };
		}
	}
	return { kind: "unknown", type: column.size > 0 ? fieldName(column, type) : type.id, size: column.size };
}

const dateNames: Readonly<Record<string, string>> = { date: "date16", date32: "date32" };

/** How the values of a result are read. */
export function pythonShapeOf(type: DataType): PythonShape {
	return shapeOf(type.id === "low_cardinality" ? (type as LowCardinalityType).nested : type);
}

function shapeOf(type: DataType): PythonShape {
	const code = codes[type.id];
	if (code) return { kind: "integer", code };
	switch (type.id) {
		case "float32":
		case "float64":
			return { kind: "float", code: type.id === "float32" ? "f" : "d" };
		case "bool":
			return { kind: "bool" };
		case "string":
		case "fixed_string":
			return { kind: "text" };
		case "date":
		case "date32":
			return { kind: "days", name: dateNames[type.id]! };
		case "datetime":
			return { kind: "time", name: type.id, isNano: false };
		case "datetime64":
			return { kind: "time", name: type.id, isNano: (type as DateTime64Type).scale === 9 };
		case "array":
			return { kind: "array", of: shapeOf((type as ArrayType).nested) };
		case "nullable":
			return { kind: "nullable", of: shapeOf((type as NullableType).nested) };
		case "tuple":
			return { kind: "tuple", of: (type as TupleType).elements.map(shapeOf) };
		case "map":
			return { kind: "map", keys: shapeOf((type as MapType).key), values: shapeOf((type as MapType).value) };
		case "nothing":
			return { kind: "none" };
	}
	return { kind: "unknown", type: decodeUtf8(type.name) };
}

/** Days outside of the calendar become its first or last one. */
const calendarDay = (day: number): number => Math.max(0, Math.min(lastIndex, day + epochIndex)) - epochIndex;

/** From what a clock shows to seconds since 1970. */
function timesOf({ data, offsets }: Extract<PythonWire, { kind: "time" }>): Float64Array {
	const here = TimeZone.get(getServerTimeZone());
	return data.map((clock, row) => {
		const day = Math.floor(clock / secondsPerDay);
		const second = clock - day * secondsPerDay;
		const offset = offsets![row]!;
		return offset === NO_ZONE ? here.timeOn(dayIndex(calendarDay(day)), second) : calendarDay(day) * secondsPerDay + second - offset;
	});
}

function timeColumn(column: Extract<PythonWire, { kind: "time" }>, type: DataType): Column {
	const times = timesOf(column);
	if (type.id === "datetime") return new ColumnVector("u32", Uint32Array.from(times));
	const ticks = 10n ** BigInt((type as DateTime64Type).scale);
	const { micros } = column;
	const result = new BigInt64Array(times.length);
	for (const [row, time] of times.entries()) {
		const part = (BigInt(micros[row]!) * ticks) / 1_000_000n;
		// The part of a second goes away from 1970 in both directions.
		result[row] = BigInt(time) * ticks + (time < 0 ? -part : part);
	}
	return new ColumnVector("i64", result);
}

function sizeOf(column: PythonWire): number {
	if ("size" in column) return column.size;
	if (column.kind === "nullable") return column.nulls.length;
	if (column.kind === "text") return column.lengths.length;
	return "offsets" in column && column.kind !== "time" ? column.offsets!.length - 1 : (column.data as Uint8Array).length;
}

/** The column of a result. */
export function fromPython(column: PythonWire, type: DataType): Column {
	if (type.id === "low_cardinality") return ColumnLowCardinality.encode(fromPython(column, (type as LowCardinalityType).nested));
	switch (column.kind) {
		case "number":
			return new ColumnVector(type.createColumn().kind as VectorKind, column.data);
		case "bool":
			return new ColumnVector("u8", column.data);
		case "days": {
			const days = column.data.map((day) => (day < -epochIndex ? 0 : calendarDay(day)));
			return type.id === "date" ? new ColumnVector("u16", Uint16Array.from(days)) : new ColumnVector("i32", days);
		}
		case "time":
			return timeColumn(column, type);
		case "text": {
			const strings = new ColumnString(offsetsOf(column.lengths), column.chars);
			return type.id === "fixed_string" ? paddedStrings(strings, type as FixedStringType) : strings;
		}
		case "array":
			return new ColumnArray(column.offsets, fromPython(column.data, (type as ArrayType).nested));
		case "map": {
			const { key, value } = type as MapType;
			return ColumnMap.from(column.offsets, fromPython(column.keys, key), fromPython(column.values, value));
		}
		case "nullable":
			return new ColumnNullable(fromPython(column.data, (type as NullableType).nested), column.nulls);
		case "tuple": {
			const { elements } = type as TupleType;
			return new ColumnTuple(
				column.elements.map((element, i) => fromPython(element, elements[i]!)),
				column.size,
			);
		}
	}
	return type.defaults(sizeOf(column));
}
