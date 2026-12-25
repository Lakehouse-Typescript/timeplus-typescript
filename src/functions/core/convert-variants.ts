import {
	type Column,
	ColumnLowCardinality,
	ColumnNullable,
	ColumnVariant,
	NULL_DISCRIMINATOR,
	VariantBuilder,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	type DataType,
	isLowCardinality,
	isNullable,
	isStringOrFixedString,
	isVariant,
	LowCardinalityType,
	parseType,
	removeLowCardinality,
	removeNullable,
	type VariantType,
} from "../../types/index.ts";
import type { Conversion, Converter } from "./convert.ts";
import { selectRows } from "./select.ts";

/** Conversions from and into `variant` and `dynamic`. */

/** The type that a variant keeps values of a type as: without nulls, but with the dictionary. */
export function variantTypeOf(type: DataType): DataType {
	if (isLowCardinality(type)) return isNullable(type.nested) ? new LowCardinalityType(type.nested.nested) : type;
	return removeNullable(type);
}

/** Splits a column that may have nulls into its values and the places of these. */
function splitNulls(column: Column, rows: number): { values: Column; discriminators: Uint8Array; offsets: Uint32Array } {
	const discriminators = new Uint8Array(rows);
	const offsets = new Uint32Array(rows);
	let values = column;
	if (column instanceof ColumnNullable) values = column.nested;
	else if (column instanceof ColumnLowCardinality && column.dictionary instanceof ColumnNullable) {
		values = new ColumnLowCardinality(column.dictionary.nested, column.indexes);
	}
	for (let row = 0; row < rows; row++) {
		if (column.isNullAt(row)) discriminators[row] = NULL_DISCRIMINATOR;
		else offsets[row] = row;
	}
	return { values, discriminators, offsets };
}

const isText = (type: DataType) => isStringOrFixedString(removeNullable(removeLowCardinality(type)));

/** Reads the values of strings, whatever type they have. */
function readTexts(from: DataType, to: DataType, cast: Converter): Conversion {
	const read = cast.wholeTexts(to, false);
	return (column, rows) => {
		const plain = isLowCardinality(from) ? (column as ColumnLowCardinality).decode() : column;
		return plain instanceof ColumnNullable ? read(plain.nested, rows, plain.nulls) : read(plain, rows);
	};
}

const isOnlyNull = (type: DataType) => isNullable(type) && type.nested.id === "nothing";

export function columnToVariant(from: DataType, to: VariantType, cast: Converter): Conversion {
	if (isOnlyNull(from)) return (_, rows) => to.defaults(rows);
	const { name } = variantTypeOf(from);
	const index = to.variants.findIndex((variant) => variant.name === name);
	if (isText(from) && (index < 0 || to.variants.length > 1)) return readTexts(from, to, cast);
	if (index < 0) {
		throw new DbError(
			"CANNOT_CONVERT_TYPE",
			`Cannot convert type ${from.name} to ${to.name}. Conversion to Variant allowed only for types from this Variant`,
		);
	}
	const names = to.variants.map((variant) => variant.name);
	return (column, rows) => {
		const { values, discriminators, offsets } = splitNulls(column, rows);
		for (let row = 0; row < rows; row++) if (discriminators[row] === 0) discriminators[row] = index;
		const variants = to.variants.map((variant, i) => (i === index ? values : variant.createColumn()));
		return new ColumnVariant(names, variants, discriminators, offsets);
	};
}

export function variantToVariant(from: VariantType, to: VariantType): Conversion {
	if (from.equals(to)) return (column) => column;
	const names = to.variants.map((variant) => variant.name);
	const places = from.variants.map((variant) => names.indexOf(variant.name));
	if (places.includes(-1)) {
		throw new DbError(
			"CANNOT_CONVERT_TYPE",
			`Cannot convert type ${from.name} to ${to.name}. Conversion between variant types is allowed only when new variant type is an extension of an initial one`,
		);
	}
	return (column) => {
		const source = column as ColumnVariant;
		const variants = to.variants.map((variant) => {
			const index = source.types.indexOf(variant.name);
			return index < 0 ? variant.createColumn() : source.variants[index]!;
		});
		const moved = source.types.map((name) => names.indexOf(name));
		const discriminators = source.discriminators.map((index) => (index === NULL_DISCRIMINATOR ? index : moved[index]!));
		return new ColumnVariant(names, variants, discriminators, source.offsets);
	};
}

/** Changes each type that is in the column on its own. The types of a dynamic column (without `from`) are known only when it is there. */
export function variantToColumn(from: VariantType | undefined, to: DataType, cast: Converter): Conversion {
	const plan = (type: DataType): Conversion | undefined => {
		if (!cast.orNull) return cast.plan(type, to);
		try {
			const conversion = cast.plan(type, to);
			conversion(type.defaults(1), 1);
			return conversion;
		} catch (error) {
			if (error instanceof DbError) return undefined;
			throw error;
		}
	};
	const planned = new Map(from?.variants.map((type) => [type.name, plan(type)]));
	return (column, rows) => {
		const { types, variants, discriminators, offsets } = column as ColumnVariant;
		const choice = new Uint16Array(rows);
		const sources: Column[] = [to.defaults(rows)];
		for (let index = 0; index < types.length; index++) {
			// The values of the type, with the default value in all other rows.
			const places = new Int32Array(rows).fill(-1);
			let count = 0;
			for (let row = 0; row < rows; row++) {
				if (discriminators[row] !== index) continue;
				places[row] = offsets[row]!;
				count++;
			}
			if (count === 0) continue;
			const used = new Int32Array(count);
			for (let row = 0, next = 0; row < rows; row++) {
				if (places[row]! < 0) continue;
				used[next] = places[row]!;
				places[row] = next++;
			}
			const name = types[index]!;
			if (!planned.has(name)) planned.set(name, plan(parseType(name)));
			const conversion = planned.get(name);
			if (!conversion) continue;
			for (let row = 0; row < rows; row++) if (places[row]! >= 0) choice[row] = sources.length;
			sources.push(conversion(variants[index]!.gather(used), count).gather(places));
		}
		return sources.length === 1 ? sources[0]! : selectRows(choice, sources, rows);
	};
}

export function columnToDynamic(from: DataType, to: DataType, cast: Converter): Conversion {
	if (isVariant(from)) {
		return (column) => {
			const { types, variants, discriminators, offsets } = column as ColumnVariant;
			return new ColumnVariant(types, variants, discriminators, offsets, "dynamic");
		};
	}
	if (isOnlyNull(from)) return (_, rows) => to.defaults(rows);
	if (cast.context.settings.bool("cast_string_to_dynamic_use_inference") && isText(from)) return readTexts(from, to, cast);
	const { name } = variantTypeOf(from);
	return (column, rows) => {
		const { values, discriminators, offsets } = splitNulls(column, rows);
		return new ColumnVariant([name], [values], discriminators, offsets, "dynamic");
	};
}

/** Keeps the types with the most values; those of the others become shared data. */
export function limitTypes(column: ColumnVariant, maxTypes: number): ColumnVariant {
	if (column.maxTypes <= maxTypes) return column;
	const { types: names, variants, shared, statistics } = column;
	const size = (index: number) => statistics?.values.get(names[index]!) ?? variants[index]!.size;
	const own = [...names.keys()].filter((index) => !shared.has(index));
	own.sort((a, b) => size(b) - size(a) || (names[a]! < names[b]! ? 1 : -1));
	const kept = own.slice(0, maxTypes);
	const builders = kept.map((index) => variants[index]!.cloneEmpty().builder());
	const builder = new VariantBuilder(
		kept.map((index) => names[index]!),
		builders,
		"dynamic",
		{ maxTypes },
	);
	builder.appendRange(column, 0, column.size);
	return builder.finish();
}
