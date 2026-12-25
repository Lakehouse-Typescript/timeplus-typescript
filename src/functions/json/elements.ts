/** Parts of variant and dynamic columns by the name of their type. */
import {
	type Column,
	ColumnArray,
	ColumnConst,
	ColumnLowCardinality,
	ColumnString,
	type ColumnVariant,
	ColumnVector,
} from "../../columns/index.ts";
import type { ByteString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import {
	ArrayType,
	type DataType,
	EnumType,
	isArray,
	isVariant,
	LowCardinalityType,
	makeNullableSafe,
	parseType,
	types,
	type VariantType,
} from "../../types/index.ts";
import { getSubcolumn } from "../../types/subcolumns.ts";
import { register } from "../core/define.ts";
import { type ArgumentInfo, constantValue, type FunctionDefinition } from "../function.ts";

/** What stands for null in the results. */
const nameOfNull = "none";

const wrongType = (message: string): DbError => new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);

/** The type within arrays, and how to put arrays around another one. */
function withinArrays(type: DataType): { inner: DataType; wrap: (type: DataType) => DataType } {
	if (!isArray(type)) return { inner: type, wrap: (result) => result };
	const { inner, wrap } = withinArrays(type.nested);
	return { inner, wrap: (result) => new ArrayType(wrap(result)) };
}

function changeElements(column: Column, change: (column: Column) => Column): Column {
	if (column instanceof ColumnConst) return new ColumnConst(changeElements(column.data, change), column.size);
	return column instanceof ColumnArray ? new ColumnArray(column.offsets, changeElements(column.data, change)) : change(column);
}

function tryParseType(name: string): DataType | undefined {
	try {
		return parseType(name);
	} catch (error) {
		if (error instanceof DbError) return undefined;
		throw error;
	}
}

/** The type of a variant that the second argument names; undefined if there is none and the third argument stands in for it. */
function namedVariant(type: VariantType, args: readonly Parameters<typeof constantValue>[0][]): DataType | undefined {
	const name = constantValue(args[1]) as ByteString | null | undefined;
	if (typeof name !== "string" || args[1]!.type.id !== "string") {
		throw wrongType("Second argument to variant_element with Variant argument must be a constant String");
	}
	const wanted = tryParseType(name);
	const found = wanted && type.variants.find((variant) => variant.name === wanted.name);
	if (!found && args.length === 2) throw wrongType(`${type.name} doesn't contain variant with type ${name}`);
	return found;
}

function namedDynamic(arg: Parameters<typeof constantValue>[0]): DataType {
	const name = constantValue(arg);
	if (typeof name !== "string" || arg!.type.id !== "string") throw wrongType("Second argument of dynamicElement must be a constant String");
	const type = tryParseType(name);
	if (!type) throw new DbError("BAD_ARGUMENTS", `Second argument of dynamicElement must be a valid type name. Got: ${name}`);
	return type;
}

const asTheyAre = { ownNulls: true, ownLowCardinality: true, ownDynamic: true } as const;

function onVariants(
	name: string,
	returnType: (type: VariantType) => DataType,
	valuesOf: (column: ColumnVariant) => Column,
): FunctionDefinition {
	return {
		name,
		arity: 1,
		category: "Variant",
		...asTheyAre,
		returnType([arg]) {
			if (isVariant(arg!.type)) return returnType(arg!.type);
			throw wrongType(`First argument for function ${name} must be Variant, got ${arg!.type.name} instead`);
		},
		execute: ([arg]) => valuesOf(arg!.column.full() as ColumnVariant),
	};
}

function onDynamic(name: string, typeName: string, type: DataType, valuesOf: (column: ColumnVariant) => Column): FunctionDefinition {
	return {
		name,
		arity: 1,
		category: "Dynamic",
		...asTheyAre,
		returnType([arg]: readonly ArgumentInfo[]) {
			if (arg!.type.id === "dynamic") return type;
			throw wrongType(`First argument for function ${name} must be ${typeName}, got ${arg!.type.name} instead`);
		},
		execute: ([arg]) => valuesOf(arg!.column.full() as ColumnVariant),
	};
}

register(
	{
		name: "variant_element",
		category: "Variant",
		...asTheyAre,
		returnType(args) {
			if (args.length < 2 || args.length > 3) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function variant_element doesn't match: passed ${args.length}, should be 2 or 3`,
				);
			}
			const { inner, wrap } = withinArrays(args[0]!.type);
			if (!isVariant(inner)) {
				throw wrongType(`First argument for function variant_element must be Variant or Array of Variant. Actual ${args[0]!.type.name}`);
			}
			const found = namedVariant(inner, args);
			return found ? wrap(makeNullableSafe(found)) : args[2]!.type;
		},
		execute(args) {
			const variant = withinArrays(args[0]!.type).inner as VariantType;
			const found = namedVariant(variant, args);
			return found ? changeElements(args[0]!.column, (column) => getSubcolumn(variant, found.name).extract(column)) : args[2]!.column;
		},
	},
	{
		name: "dynamicElement",
		arity: 2,
		category: "Dynamic",
		...asTheyAre,
		returnType([arg, type]) {
			const { inner, wrap } = withinArrays(arg!.type);
			if (inner.id === "dynamic") return wrap(makeNullableSafe(namedDynamic(type)));
			throw wrongType(`First argument for function dynamicElement must be Variant or Array of Variant. Actual ${arg!.type.name}`);
		},
		execute([arg, type]) {
			const part = getSubcolumn(withinArrays(arg!.type).inner, namedDynamic(type).name);
			return changeElements(arg!.column, (column) => part.extract(column));
		},
	},
	onVariants(
		"variant_type",
		({ variants }) =>
			new EnumType("enum8", [...variants.map(({ name }, i): [string, number] => [name, (i << 24) >> 24]), [nameOfNull, -1]]),
		({ discriminators }) => new ColumnVector("i8", Int8Array.from(discriminators)),
	),
	onDynamic("dynamic_type", "Dynamic", new LowCardinalityType(types.string), ({ types: names, discriminators }) => {
		const dictionary = ColumnString.of(["", nameOfNull, ...names]);
		return new ColumnLowCardinality(
			dictionary,
			Uint32Array.from(discriminators, (discriminator) => (discriminator < names.length ? discriminator + 2 : 1)),
		);
	}),
	onDynamic(
		"is_dynamic_element_in_shared_data",
		"dynamic",
		types.bool,
		({ shared, discriminators }) =>
			new ColumnVector(
				"u8",
				discriminators.map((discriminator) => (shared.has(discriminator) ? 1 : 0)),
			),
	),
);
