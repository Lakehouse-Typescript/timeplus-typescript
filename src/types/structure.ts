/** Which paths and types of json and dynamic columns have a column of their own once such columns are merged. */
import {
	type Column,
	ColumnArray,
	ColumnMap,
	ColumnNullable,
	ColumnObject,
	type ColumnStatistics,
	ColumnTuple,
	ColumnVariant,
	NameCounts,
	NULL_DISCRIMINATOR,
	sharedTypesName,
} from "../columns/index.ts";
import {
	type DataType,
	type DynamicType,
	isArray,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	isVariant,
	type VariantType,
} from "./data-type.ts";
import { parseType } from "./factory.ts";
import type { JsonType } from "./json-type.ts";

/** Of so many types and paths without a column of their own the statistics know the numbers of values. */
const sharedTypesLimit = 256;
const sharedPathsLimit = 10000;

/** True for types whose parts depend on the values, such as `json`. */
export function hasDynamicStructure(type: DataType): boolean {
	if (type.id === "json" || type.id === "dynamic") return true;
	if (isArray(type) || isNullable(type) || isLowCardinality(type)) return hasDynamicStructure(type.nested);
	if (isMap(type)) return hasDynamicStructure(type.key) || hasDynamicStructure(type.value);
	if (isTuple(type)) return type.elements.some(hasDynamicStructure);
	return isVariant(type) && type.variants.some(hasDynamicStructure);
}

/** Adds up numbers of values by type or path. */
class Totals {
	readonly #totals = new NameCounts();

	add(name: string, count: number): void {
		this.#totals.add(name, count);
	}

	addShared(statistics: ColumnStatistics | undefined): void {
		if (statistics) for (const [name, count] of statistics.shared) this.add(name, count);
	}

	/** The names with the most values, and the statistics of a column with these. */
	choose(most: number, sharedLimit: number): { names: string[]; statistics: ColumnStatistics } {
		const all = [...this.#totals];
		if (all.length > most) all.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1));
		const values = new Map(all.slice(0, most));
		return { names: [...values.keys()], statistics: { source: "merge", values, shared: all.slice(most, most + sharedLimit) } };
	}
}

function commonDynamic({ maxTypes }: DynamicType | { maxTypes: number }, columns: readonly ColumnVariant[]): ColumnVariant {
	const totals = new Totals();
	let allShared = 0;
	for (const { types, shared, discriminators, statistics } of columns) {
		const counts = new Float64Array(NULL_DISCRIMINATOR + 1);
		for (const discriminator of discriminators) counts[discriminator]!++;
		let sharedCount = 0;
		types.forEach((name, i) => {
			if (shared.has(i)) sharedCount += counts[i]!;
			else totals.add(name, statistics?.values.get(name) ?? counts[i]!);
		});
		allShared += statistics?.values.get(sharedTypesName) ?? sharedCount;
		totals.addShared(statistics);
	}
	const { names, statistics } = totals.choose(maxTypes, sharedTypesLimit);
	const variants = names.map((name) => {
		const parts = columns.flatMap(({ types, variants: all, shared }) => all.filter((_, i) => types[i] === name && !shared.has(i)));
		return commonStructure(parseType(name), parts);
	});
	const values = new Map([...statistics.values, [sharedTypesName, allShared]]);
	return new ColumnVariant(names, variants, new Uint8Array(0), new Uint32Array(0), "dynamic", {
		maxTypes: names.length,
		statistics: { ...statistics, values },
	});
}

function commonObject(type: JsonType, columns: readonly ColumnObject[]): ColumnObject {
	const totals = new Totals();
	for (const { dynamicPaths, statistics } of columns) {
		for (const [path, { discriminators }] of dynamicPaths) {
			let count = statistics?.values.get(path);
			if (count === undefined) {
				count = 0;
				for (const discriminator of discriminators) if (discriminator !== NULL_DISCRIMINATOR) count++;
			}
			totals.add(path, count);
		}
		totals.addShared(statistics);
	}
	const { maxTypes } = type;
	const { names, statistics } = totals.choose(type.maxPaths, sharedPathsLimit);
	const dynamic = names.map((path): [string, ColumnVariant] => {
		const parts = columns.map(({ dynamicPaths }) => dynamicPaths.get(path)).filter((column) => column !== undefined);
		return [path, commonDynamic({ maxTypes }, parts)];
	});
	const typed = Array.from(type.typedPaths, ([path, inner]): [string, Column] => [
		path,
		commonStructure(
			inner,
			columns.map(({ typedPaths }) => typedPaths.get(path)!),
		),
	]);
	const { sharedData } = ColumnObject.empty([], type);
	return new ColumnObject(typed, dynamic, sharedData, { maxPaths: names.length, maxTypes }, statistics);
}

/**
 * An empty column for the rows of all these columns, which have the same type. The paths and types with the most values get a column of
 * their own; those that have to go to the shared data stay there.
 */
export function commonStructure(type: DataType, columns: readonly Column[]): Column {
	if (!hasDynamicStructure(type)) return type.createColumn();
	if (type.id === "dynamic") return commonDynamic(type as DynamicType, columns as ColumnVariant[]);
	if (type.id === "json") return commonObject(type as JsonType, columns as ColumnObject[]);
	if (isArray(type)) {
		const inner = commonStructure(
			type.nested,
			(columns as ColumnArray[]).map(({ data }) => data),
		);
		return new ColumnArray(new Uint32Array(1), inner);
	}
	if (isNullable(type)) {
		const inner = commonStructure(
			type.nested,
			(columns as ColumnNullable[]).map(({ nested }) => nested),
		);
		return new ColumnNullable(inner, new Uint8Array(0));
	}
	if (isMap(type)) {
		const maps = columns as ColumnMap[];
		const keys = maps.map((column) => column.keys);
		const values = maps.map((column) => column.values);
		return ColumnMap.from(new Uint32Array(1), commonStructure(type.key, keys), commonStructure(type.value, values));
	}
	const parts = (nested: readonly DataType[], partsOf: (column: Column) => readonly Column[]): Column[] =>
		nested.map((inner, i) =>
			commonStructure(
				inner,
				columns.map((column) => partsOf(column)[i]!),
			),
		);
	if (isTuple(type)) return new ColumnTuple(parts(type.elements, (column) => (column as ColumnTuple).elements));
	const { variants } = type as VariantType;
	return new ColumnVariant(
		variants.map(({ name }) => name),
		parts(variants, (column) => (column as ColumnVariant).variants),
		new Uint8Array(0),
		new Uint32Array(0),
	);
}

/** The column with the statistics of `structure`, or undefined if it has other paths or types. */
function adopt(column: Column, structure: Column): Column | undefined {
	const all = (columns: readonly Column[], structures: readonly Column[]): Column[] | undefined => {
		const adopted: Column[] = [];
		for (let i = 0; i < columns.length; i++) {
			const next = adopt(columns[i]!, structures[i]!);
			if (!next) return undefined;
			adopted.push(next);
		}
		return adopted;
	};
	if (column instanceof ColumnArray) {
		const data = adopt(column.data, (structure as ColumnArray).data);
		return data && new ColumnArray(column.offsets, data);
	}
	if (column instanceof ColumnNullable) {
		const nested = adopt(column.nested, (structure as ColumnNullable).nested);
		return nested && new ColumnNullable(nested, column.nulls);
	}
	if (column instanceof ColumnMap) {
		const { keys, values } = structure as ColumnMap;
		const parts = all([column.keys, column.values], [keys, values]);
		return parts && ColumnMap.from(column.offsets, parts[0]!, parts[1]!);
	}
	if (column instanceof ColumnTuple) {
		const elements = all(column.elements, (structure as ColumnTuple).elements);
		return elements && new ColumnTuple(elements, column.size);
	}
	if (column instanceof ColumnVariant) {
		const { types, variants, kind, maxTypes, statistics } = structure as ColumnVariant;
		const { shared } = column;
		if (column.types.length - shared.size !== types.length) return undefined;
		const places = column.types.map((name, i) => (shared.has(i) ? -1 : types.indexOf(name)));
		if (places.some((place, i) => place < 0 && !shared.has(i))) return undefined;
		const adopted = all(
			column.variants,
			places.map((place, i) => (place < 0 ? column.variants[i]! : variants[place]!)),
		);
		return (
			adopted && new ColumnVariant(column.types, adopted, column.discriminators, column.offsets, kind, { maxTypes, shared, statistics })
		);
	}
	if (!(column instanceof ColumnObject)) return column;
	const { typedPaths, dynamicPaths, limits, statistics } = structure as ColumnObject;
	const paths = [...dynamicPaths.keys()];
	if (paths.length !== column.dynamicPaths.size || paths.some((path) => !column.dynamicPaths.has(path))) return undefined;
	const typed = all([...column.typedPaths.values()], [...typedPaths.values()]);
	const dynamic = all([...column.dynamicPaths.values()], [...dynamicPaths.values()]);
	if (!typed || !dynamic) return undefined;
	return new ColumnObject(
		[...typedPaths.keys()].map((path, i) => [path, typed[i]!]),
		paths.map((path, i) => [path, dynamic[i] as ColumnVariant]),
		column.sharedData,
		limits,
		statistics,
	);
}

/** The same rows with the paths and types of `structure`, which {@link commonStructure} gave. */
export function withStructure(column: Column, structure: Column): Column {
	const adopted = adopt(column, structure);
	if (adopted) return adopted;
	const builder = structure.builder(column.size);
	builder.appendRange(column, 0, column.size);
	const changed = builder.finish();
	return adopt(changed, structure) ?? changed;
}
