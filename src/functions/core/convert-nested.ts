import { type Column, ColumnArray, ColumnMap, ColumnTuple } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, type DataType, isArray, isMap, isTuple, TupleType } from "../../types/index.ts";
import type { Conversion, Converter } from "./convert.ts";

/** Conversions into arrays, tuples and maps. */

const mismatch = (message: string) => new DbError("TYPE_MISMATCH", message);
const leftAndRight = (from: DataType, to: DataType) => `Left type: ${from.name}, right type: ${to.name}`;

function dimensions(type: DataType): number {
	let count = 0;
	for (let inner = type; isArray(inner); inner = inner.nested) count++;
	return count;
}

export function arrayConversion(from: DataType, to: DataType, cast: Converter): Conversion {
	if (from.id === "string") return cast.wholeTexts(to, false);
	const source = isMap(from) ? new ArrayType(new TupleType([from.key, from.value])) : from;
	if (!isArray(source) || !isArray(to)) {
		throw mismatch("CAST AS array can only be performed between same-dimensional array, map or string types");
	}
	if (dimensions(source) !== dimensions(to) && source.nested.id !== "nothing") {
		throw mismatch("CAST AS array can only be performed between same-dimensional array types");
	}
	const convert = cast.plan(source.nested, to.nested);
	return (column) => {
		const { offsets, data } = (column instanceof ColumnMap ? column.nested : (column as ColumnArray)).compact();
		return new ColumnArray(offsets, convert(data, data.size));
	};
}

export function tupleConversion(from: DataType, to: DataType, cast: Converter): Conversion {
	if (from.id === "string") return cast.wholeTexts(to, false);
	if (!isTuple(from) || !isTuple(to)) {
		throw mismatch(`CAST AS tuple can only be performed between tuple types or from string.\n${leftAndRight(from, to)}`);
	}
	// Tuples with names are matched by these, and what is missing gets the default value.
	const byName = from.hasNames && to.hasNames;
	if (!byName && from.elements.length !== to.elements.length) {
		throw mismatch(
			`CAST AS tuple can only be performed between tuple types with the same number of elements or from String.\n${leftAndRight(from, to)}`,
		);
	}
	const elements = to.elements.map((type, i): Conversion => {
		const position = byName ? from.names.indexOf(to.names[i]!) : i;
		if (position < 0) return (_, rows) => type.defaults(rows);
		const convert = cast.plan(from.elements[position]!, type);
		return (column, rows) => convert((column as ColumnTuple).elements[position]!, rows);
	});
	return (column, rows) =>
		new ColumnTuple(
			elements.map((convert) => convert(column, rows)),
			rows,
		);
}

export function mapConversion(from: DataType, to: DataType, cast: Converter): Conversion {
	if (!isMap(to)) throw mismatch(`Unsupported types to CAST AS map. ${leftAndRight(from, to)}`);
	/** The conversion of keys and values that stand at the same places. */
	const planPairs = (key: DataType, value: DataType) => {
		const convertKeys = cast.plan(key, to.key);
		const convertValues = cast.plan(value, to.value);
		return (offsets: Uint32Array, keys: Column, values: Column) =>
			ColumnMap.from(offsets, convertKeys(keys, keys.size), convertValues(values, values.size));
	};
	if (isTuple(from)) {
		const [keys, values] = from.elements;
		if (!keys || !values || from.elements.length !== 2) {
			throw mismatch(`CAST AS map from tuple requeires 2 elements. ${leftAndRight(from, to)}`);
		}
		if (!isArray(keys) || !isArray(values)) throw mismatch(`CAST AS map can only be performed from tuples of array. Got: ${from.name}`);
		const convert = planPairs(keys.nested, values.nested);
		return (column) => {
			const [a, b] = (column as ColumnTuple).elements.map((element) => (element as ColumnArray).compact()) as [ColumnArray, ColumnArray];
			if (a.offsets.some((offset, i) => offset !== b.offsets[i])) {
				throw mismatch("CAST AS map can only be performed from tuple of arrays with equal sizes.");
			}
			return convert(a.offsets, a.data, b.data);
		};
	}
	if (isArray(from)) {
		const pair = from.nested;
		if (!isTuple(pair) || pair.elements.length !== 2) {
			throw mismatch(`CAST AS map from array requeires nested tuple of 2 elements. ${leftAndRight(from, to)}`);
		}
		const convert = planPairs(pair.elements[0]!, pair.elements[1]!);
		return (column) => {
			const { offsets, data } = (column as ColumnArray).compact();
			const [keys, values] = (data as ColumnTuple).elements;
			return convert(offsets, keys!, values!);
		};
	}
	if (!isMap(from)) throw mismatch(`Unsupported types to CAST AS map. ${leftAndRight(from, to)}`);
	const convert = planPairs(from.key, from.value);
	return (column) => {
		const { offsets, keys, values } = (column as ColumnMap).compact();
		return convert(offsets, keys, values);
	};
}
