import { type Column, type ColumnBuilder, ColumnObject, ColumnVariant, JsonObjectValue, type Value } from "../../columns/index.ts";
import type { ByteString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { startsWithSkipped } from "../../serialization/json-extract.ts";
import { ArrayType, type DataType, DynamicType, isJson, type JsonType, parseType, TupleType } from "../../types/index.ts";
import type { Conversion, Converter } from "./convert.ts";
import { writeTexts } from "./convert-text.ts";
import { limitTypes } from "./convert-variants.ts";

/** Tuples and maps become the json that formats write for them. */
function valuesToJson(from: DataType, to: JsonType, cast: Converter): Conversion {
	const settings: FormatSettings = { ...cast.format, json: { ...cast.format.json, quoteIntegers: false } };
	const read = cast.wholeTexts(to, false, false);
	return (column, rows, nulls) => read(writeTexts(column, from, rows, "json", settings), rows, nulls);
}

/** Objects inside of arrays have a type that depends on the type of the whole column. */
function withNestedJson(type: DataType, nested: JsonType): DataType {
	if (isJson(type)) return nested;
	if (type instanceof ArrayType) return new ArrayType(withNestedJson(type.nested, nested));
	if (type instanceof TupleType) {
		return new TupleType(
			type.elements.map((element) => withNestedJson(element, nested)),
			type.names,
		);
	}
	return type;
}

/** Gives the objects inside of a dynamic column another type. */
function convertNested(column: ColumnVariant, nested: JsonType, cast: Converter): ColumnVariant {
	const from = column.types.map((name) => parseType(name));
	const to = from.map((type) => withNestedJson(type, nested));
	if (from.every((type, index) => type.equals(to[index]!))) return column;
	return new ColumnVariant(
		to.map((type) => type.name),
		column.variants.map((values, index) => cast.plan(from[index]!, to[index]!)(values, values.size)),
		column.discriminators,
		column.offsets,
		"dynamic",
		column,
	);
}

const identity = <T>(value: T): T => value;
const isSkipped = (path: ByteString, type: JsonType) => startsWithSkipped(path, type.skipPaths, true) || type.matchesSkipPattern(path);
const countValues = (column: ColumnVariant) => column.discriminators.reduce((count, place) => count + (place === 255 ? 0 : 1), 0);

function jsonToJson(from: JsonType, to: JsonType, cast: Converter): Conversion {
	const oldDynamic = new DynamicType(from.maxTypes);
	const newDynamic = new DynamicType(to.maxTypes);
	const nested = to.nestedObjects;
	const changesNested = !from.nestedObjects.equals(nested);
	const typedPlans = new Map<ByteString, Conversion>();
	for (const [path, type] of from.typedPaths) typedPlans.set(path, cast.plan(type, to.typedPaths.get(path) ?? newDynamic));
	for (const [path, type] of to.typedPaths) if (!from.typedPaths.has(path)) typedPlans.set(path, cast.plan(oldDynamic, type));

	return (column, rows) => {
		const source = column as ColumnObject;
		const typed = new Map<ByteString, Column>();
		let dynamic = new Map<ByteString, ColumnVariant>();
		for (const [path, values] of [...source.typedPaths, ...source.dynamicPaths]) {
			if (to.typedPaths.has(path)) typed.set(path, typedPlans.get(path)!(values, rows).full());
			else if (!isSkipped(path, to)) {
				const plan = typedPlans.get(path);
				dynamic.set(path, plan ? (plan(values, rows).full() as ColumnVariant) : limitTypes(values as ColumnVariant, to.maxTypes));
			}
		}
		if (changesNested) for (const [path, values] of dynamic) dynamic.set(path, convertNested(values, nested, cast));

		const rare: [ByteString, ColumnVariant][] = [];
		if (dynamic.size > to.maxPaths) {
			const sizeOf = ([path, values]: [ByteString, ColumnVariant]) =>
				from.typedPaths.has(path) ? Number.POSITIVE_INFINITY : (source.statistics?.values.get(path) ?? countValues(values));
			const sized = Array.from(dynamic, (entry) => ({ entry, size: sizeOf(entry) }));
			sized.sort((a, b) => (a.size === b.size ? (a.entry[0] < b.entry[0] ? 1 : -1) : b.size - a.size));
			dynamic = new Map(sized.slice(0, to.maxPaths).map(({ entry }) => entry));
			rare.push(...sized.slice(to.maxPaths).map(({ entry }) => entry));
		}

		const missing = [...to.typedPaths.keys()].filter((path) => !typed.has(path));
		const found = new Map<ByteString, ColumnBuilder>(missing.map((path) => [path, newDynamic.builder(rows)]));
		const changesShared = changesNested || missing.length > 0 || to.skipPaths.length > 0 || to.skipPatterns.length > 0;
		const { sharedData } =
			rare.length === 0 && (!changesShared || source.sharedPaths.size === 0)
				? source
				: moveShared(source, to, rare, found, changesNested ? (values) => convertNested(values, nested, cast) : identity);
		for (const [path, values] of found) {
			while (values.size < rows) values.appendDefault();
			typed.set(path, typedPlans.get(path)!(values.finish(), rows).full());
		}
		return new ColumnObject(typed, dynamic, sharedData, to);
	};
}

/** The shared data without what has a place of its own now, which goes to `found`, and with the paths that have lost theirs. */
function moveShared(
	source: ColumnObject,
	to: JsonType,
	rare: readonly [ByteString, ColumnVariant][],
	found: ReadonlyMap<ByteString, ColumnBuilder>,
	convert: (value: ColumnVariant) => ColumnVariant,
): ColumnObject {
	const output = ColumnObject.empty([], { maxPaths: 0, maxTypes: to.maxTypes }).builder();
	const { offsets } = source.sharedData;
	for (let row = 0; row < source.size; row++) {
		const values = new Map<ByteString, Value>();
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
			const path = source.sharedPaths.get(i);
			const builder = found.get(path);
			if (builder) {
				while (builder.size < row) builder.appendDefault();
				builder.appendFrom(source.sharedValueAt(i), 0);
			} else if (!isSkipped(path, to)) values.set(path, convert(source.sharedValueAt(i)).get(0));
		}
		for (const [path, column] of rare) if (!column.isNullAt(row)) values.set(path, column.get(row));
		output.append(new JsonObjectValue(values));
	}
	return output.finish() as ColumnObject;
}

export function jsonConversion(from: DataType, to: JsonType, cast: Converter): Conversion {
	if (from.id === "string") return cast.wholeTexts(to, false, false);
	if (from.id === "tuple" || from.id === "map") return valuesToJson(from, to, cast);
	if (isJson(from)) return jsonToJson(from, to, cast);
	throw new DbError("TYPE_MISMATCH", `Cast to JSON can be performed only from String/Map/Object/Tuple/JSON. Got: ${from.name}`);
}
