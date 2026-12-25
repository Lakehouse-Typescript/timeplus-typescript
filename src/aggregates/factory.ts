import type { Value } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { ArrayType, type DataType, LowCardinalityType, MapType, NullableType, TupleType, types, withCustomName } from "../types/index.ts";
import { type AggregateFunction, type AggregateFunctionFamily, AggregateFunctionType, findAggregateFamily } from "./aggregate-function.ts";
import {
	ArrayFunction,
	ForEachFunction,
	MapFunction,
	MergeFunction,
	OrFillFunction,
	ResampleFunction,
	SimpleStateFunction,
	StateFunction,
} from "./combinators.ts";
import { DistinctFunction, RetractableDistinctFunction, StreamingDistinctFunction } from "./distinct.ts";
import { FilteredFunction, skipNulls } from "./filtered.ts";
import { aggregateFunctionHints } from "./hints.ts";
import { NothingFunction } from "./nothing.ts";
import { stateKeyOf } from "./state-types.ts";
import { BoundAggregate, getSigned, getUnsigned, illegalType, type NullOptions, parameterText, wrongCount } from "./support.ts";
import { TimeWeightedFunction } from "./time-weighted.ts";

/** A suffix that makes another function out of an aggregate function. */
interface Combinator {
	readonly suffix: string;
	/** Used by the server itself and not in queries. */
	readonly internal?: boolean;
	readonly nests?: boolean;
	argumentTypes?(types: readonly DataType[]): readonly DataType[];
	parameters?(parameters: readonly Value[]): readonly Value[];
	make(nested: AggregateFunction, types: readonly DataType[], parameters: readonly Value[], context: Context): AggregateFunction;
}

interface Context {
	readonly settings: Settings | undefined;
	readonly findUserDefined?: AggregateOptions["findUserDefined"];
	/** The innermost function, set as soon as it is found. */
	family: AggregateFunctionFamily | undefined;
}

function wrongArguments(suffix: string): never {
	wrongCount(`Incorrect number of arguments for aggregate function with ${suffix} suffix`);
}

function arrayElements(suffix: string, types: readonly DataType[]): DataType[] {
	return types.map((type) =>
		type instanceof ArrayType
			? type.nested
			: illegalType(`Illegal type ${type.name} of argument for aggregate function with ${suffix} suffix. Must be array.`),
	);
}

function stateArgument(types: readonly DataType[]): AggregateFunctionType {
	const [type] = types;
	if (types.length !== 1) wrongArguments("_merge");
	if (type instanceof AggregateFunctionType) return type;
	return illegalType(`Illegal type ${type!.name} of argument for aggregate function with _merge suffix. It must be AggregateFunction(...)`);
}

/** The types of two or more arrays, given as arguments or as one tuple. */
function mappedArrays(types: readonly DataType[]): readonly ArrayType[] | undefined {
	const [first] = types;
	const list = types.length === 1 && first instanceof TupleType ? first.elements : types;
	return list.length >= 2 && list.every((type) => type instanceof ArrayType) ? (list as readonly ArrayType[]) : undefined;
}

const unsorted: readonly Combinator[] = [
	{
		suffix: "_if",
		argumentTypes(list) {
			if (list.length === 0) wrongArguments("_if");
			const last = list[list.length - 1]!;
			if (last.id !== "uint8" && last.id !== "bool")
				illegalType(`Illegal type ${last.name} of last argument for aggregate function with _if suffix`);
			return list.slice(0, -1);
		},
		make: (nested, argumentTypes, parameters) =>
			new FilteredFunction(nested, {
				name: `${nested.name}_if`,
				argumentTypes,
				parameters,
				condition: true,
				nullableResult: false,
				writesPresence: false,
			}) as AggregateFunction,
	},
	{
		suffix: "_array",
		nests: true,
		argumentTypes(list) {
			if (list.length === 0) wrongCount("-_array aggregate functions require at least one argument");
			return arrayElements("_array", list);
		},
		make: (nested, list, parameters) => new ArrayFunction(nested, list, parameters) as AggregateFunction,
	},
	{
		suffix: "_for_each",
		argumentTypes: (list) => arrayElements("_for_each", list),
		make: (nested, list, parameters) => new ForEachFunction(nested, list, parameters) as AggregateFunction,
	},
	{
		suffix: "_simple_state",
		make(nested, list, parameters, { settings }) {
			const type = nested.resultType;
			checkSimple(nested);
			const inner = getAggregateFunction(nested.name, [type], nested.parameters, settings);
			return new SimpleStateFunction(nested, list, parameters, simpleType(type, inner, [type], parameters)) as AggregateFunction;
		},
	},
	{
		suffix: "_state",
		make: (nested, list, parameters) => new StateFunction(nested, list, parameters) as AggregateFunction,
	},
	{
		suffix: "_merge",
		argumentTypes: (list) => stateArgument(list).function.argumentTypes,
		make(nested, list, parameters) {
			const type = stateArgument(list);
			if (stateKeyOf(nested) !== stateKeyOf(type.function)) {
				illegalType(
					`Illegal type ${type.name} of argument for aggregate function with _merge suffix. ` +
						`because it corresponds to different aggregate function: ${type.function.name} instead of ${nested.name}`,
				);
			}
			return new MergeFunction(nested, type, parameters) as AggregateFunction;
		},
	},
	{ suffix: "_null", internal: true, make: (nested) => nested },
	{ suffix: "_null_retract", internal: true, make: (nested) => nested },
	{
		suffix: "_or_null",
		nests: true,
		make: (nested, list, parameters) => new OrFillFunction(nested, list, parameters, true) as AggregateFunction,
	},
	{
		suffix: "_or_default",
		nests: true,
		make: (nested, list, parameters) => new OrFillFunction(nested, list, parameters, false) as AggregateFunction,
	},
	{
		suffix: "_resample",
		argumentTypes(list) {
			if (list.length === 0) wrongArguments("_resample");
			return list.slice(0, -1);
		},
		parameters(parameters) {
			if (parameters.length < 3) wrongCount("Incorrect number of parameters for aggregate function with _resample suffix");
			return parameters.slice(0, -3);
		},
		make(nested, list, parameters) {
			const { id } = list[list.length - 1]!;
			const [begin, end, step] = parameters.slice(-3) as [Value, Value, Value];
			const unsigned = /^(uint(8|16|32|64)|bool|date|date32|datetime|datetime64)$/.test(id);
			if (!unsigned && !/^(int(8|16|32|64)|enum8|enum16|interval)$/.test(id)) {
				illegalType(
					"Illegal types of argument for aggregate function _resample, the type of the last argument should be native integer or integer-like",
				);
			}
			const read = unsigned ? getUnsigned : getSigned;
			const range = [read(begin), read(end), getUnsigned(step)];
			return new ResampleFunction(nested, list, parameters, range, !unsigned) as AggregateFunction;
		},
	},
	{
		suffix: "_distinct",
		argumentTypes: (list) => (list.length === 0 ? wrongArguments("_distinct") : list),
		make: (nested, list, parameters) => new DistinctFunction(nested, list, parameters) as AggregateFunction,
	},
	{
		suffix: "_distinct_streaming",
		argumentTypes: (list) => (list.length === 0 ? wrongArguments("_distinct_streaming") : list),
		make: (nested, list, parameters) => new StreamingDistinctFunction(nested, list, parameters) as AggregateFunction,
	},
	{
		suffix: "_distinct_retract",
		argumentTypes: (list) => (list.length === 0 ? wrongArguments("_distinct_retract") : list),
		make: (nested, list, parameters) => new RetractableDistinctFunction(nested, list, parameters) as AggregateFunction,
	},
	{
		suffix: "_map",
		argumentTypes(list) {
			const [first] = list;
			if (!first) wrongArguments("_map");
			if (first instanceof MapType) {
				if (list.length > 1) wrongCount("_map combinator takes only one map argument");
				return [first.value];
			}
			const arrays = mappedArrays(list);
			return arrays ? [arrays[1]!.nested] : illegalType("Aggregate function _map requires map as argument");
		},
		make(nested, list, parameters, { settings }) {
			const [first] = list;
			if (first instanceof MapType) return new MapFunction(nested, first) as AggregateFunction;
			if (nested.name === "sum" || nested.name === "min" || nested.name === "max")
				return getAggregateFunction(`${nested.name}_mapped_arrays`, list, parameters, settings);
			return illegalType(`Aggregation '${nested.name}_map' is not implemented for mapped arrays`);
		},
	},
	{
		suffix: "_time_weighted",
		argumentTypes(list) {
			const name = "aggregate function aggregate function with _time_weighted suffix";
			const [value, time, end] = list;
			if (!value || !time || list.length > 3) wrongCount(`Incorrect number of arguments for ${name}`);
			if (!/^(u?int|float|decimal)\d+$/.test(value.id)) illegalType(`Illegal value type ${value.name} for ${name}`);
			if (!/^date/.test(time.id)) illegalType(`Illegal time type ${time.name} for ${name}`);
			if (end && !end.equals(time)) {
				illegalType(`The second and the third argument should be the same for ${name}, but got ${time.name} and ${end.name}`);
			}
			return [value, types.uint64];
		},
		make: (nested, list, parameters) => new TimeWeightedFunction(nested, list, parameters) as AggregateFunction,
	},
];
const combinators = unsorted.toSorted((a, b) => b.suffix.length - a.suffix.length);

function findCombinator(name: string): Combinator | undefined {
	const lower = name.toLowerCase();
	return combinators.find(({ suffix }) => lower.endsWith(suffix));
}

const timeWeighted: Record<string, string> = { avg: "avg_weighted", median: "median_exact_weighted" };

/** The type without `low_cardinality` anywhere inside. Aggregate functions never see it. */
export function withoutLowCardinality(type: DataType): DataType {
	if (type instanceof LowCardinalityType) return withoutLowCardinality(type.nested);
	if (type instanceof ArrayType) {
		const nested = withoutLowCardinality(type.nested);
		return nested === type.nested ? type : new ArrayType(nested);
	}
	if (type instanceof TupleType) {
		const elements = type.elements.map(withoutLowCardinality);
		return elements.every((element, i) => element === type.elements[i]) ? type : new TupleType(elements, type.names);
	}
	if (type instanceof MapType) {
		const key = withoutLowCardinality(type.key);
		const value = withoutLowCardinality(type.value);
		return key === type.key && value === type.value ? type : new MapType(key, value);
	}
	return type;
}

/** For changelogs the query has other names of functions already, such as `__sum_retract`, so that nothing is left to do here. */
export interface AggregateOptions {
	/** The rows come with a change of 1 or -1 as their last argument. */
	readonly changelog?: boolean;
	/** The function of a user, which may have any name that is not known here. */
	readonly findUserDefined?: (
		name: string,
		argumentTypes: readonly DataType[],
		parameters: readonly Value[],
	) => AggregateFunction | undefined;
}

/**
 * Makes an aggregate function with all of its combinators. Throws the errors of Proton for unknown names and arguments that do not fit.
 * Columns that are given to the function must not be constant or of low cardinality.
 */
export function getAggregateFunction(
	name: string,
	argumentTypes: readonly DataType[],
	parameters: readonly Value[] = [],
	settings?: Settings,
	{ findUserDefined }: AggregateOptions = {},
): AggregateFunction {
	return find(name, argumentTypes, parameters, { settings, findUserDefined, family: undefined });
}

function find(name: string, argumentTypes: readonly DataType[], parameters: readonly Value[], context: Context): AggregateFunction {
	const list = argumentTypes.map(withoutLowCardinality);
	const userDefined = context.findUserDefined?.(name, list, parameters);
	if (userDefined) return userDefined;
	if (list.some((type) => type instanceof NullableType)) {
		const nested = findPlain(
			name,
			list.map((type) => (type instanceof NullableType ? type.nested : type)),
			parameters,
			context,
			list.some((type) => type instanceof NullableType && type.nested.id === "nothing"),
		);
		const { defaultWhenEmpty = false, windowOnly = false, ownNulls = false } = context.family ?? {};
		if (!windowOnly && !(ownNulls && findAggregateFamily(name)))
			return withNulls(nested, { argumentTypes: list, parameters, defaultWhenEmpty }, name.endsWith("_retract"));
	}
	const found = findPlain(name, list, parameters, context, false);
	return found!;
}

function withNulls(nested: AggregateFunction | undefined, options: NullOptions, forChangelog: boolean): AggregateFunction {
	const { argumentTypes, parameters, defaultWhenEmpty } = options;
	if (!nested || argumentTypes.some((type) => type instanceof NullableType && type.nested.id === "nothing")) {
		return new NothingFunction([defaultWhenEmpty ? types.uint64 : new NullableType(types.nothing)], parameters) as AggregateFunction;
	}
	if (nested instanceof StateFunction) {
		const inner = withNulls(nested.nested as AggregateFunction, options, forChangelog);
		return new StateFunction(inner, inner.argumentTypes, inner.parameters) as AggregateFunction;
	}
	return around(
		nested,
		(inner) => (inner instanceof BoundAggregate ? inner.withNulls?.(options) : undefined) ?? skipNulls(inner, options, forChangelog),
	);
}

function findPlain(
	name: string,
	argumentTypes: readonly DataType[],
	parameters: readonly Value[],
	context: Context,
	hasOnlyNulls: boolean,
): AggregateFunction | undefined {
	const family = findAggregateFamily(name);
	if (family) {
		context.family = family;
		if (hasOnlyNulls && !family.defaultWhenEmpty) return undefined;
		return family.create(family.name, argumentTypes, parameters, context.settings);
	}
	const combinator = findCombinator(name);
	if (!combinator) throw unknownFunction(name);
	const { suffix } = combinator;
	if (combinator.internal)
		throw new DbError("UNKNOWN_AGGREGATE_FUNCTION", `Aggregate function combinator '${suffix}' is only for internal usage`);
	let nestedName = name.slice(0, -suffix.length);
	if (suffix === "_time_weighted") {
		const weighted = timeWeighted[nestedName.toLowerCase()];
		if (!weighted) throw new DbError("ILLEGAL_AGGREGATION", `Unknown aggregate function '${name}'`);
		nestedName = weighted;
	}
	if (!combinator.nests && nestedName.endsWith(suffix))
		throw new DbError("ILLEGAL_AGGREGATION", `Nested identical combinator '${suffix}' is not supported`);
	const nestedTypes = combinator.argumentTypes?.(argumentTypes).slice() ?? argumentTypes;
	if (nestedName === "avg_weighted" && suffix === "_time_weighted") (nestedTypes as DataType[])[1] = types.float64;
	const nested = find(nestedName, nestedTypes, combinator.parameters?.(parameters) ?? parameters, context);
	return around(nested, (inner) => combinator.make(inner, argumentTypes, parameters, context));
}

/** Makes a function around another one, whose version it takes if that has one. */
function around(nested: AggregateFunction, make: (nested: AggregateFunction) => AggregateFunction): AggregateFunction {
	const made = make(nested);
	if (made !== nested && made instanceof BoundAggregate) made.adoptVersion(nested, (inner) => around(inner, make));
	return made;
}

let isOrdinaryFunction: (name: string) => boolean = () => false;

/** Tells the factory how to find out that a name belongs to a function that is not an aggregate function, for its messages. */
export function setOrdinaryFunctions(find: (name: string) => boolean): void {
	isOrdinaryFunction = find;
}

function unknownFunction(name: string): DbError {
	const extra = isOrdinaryFunction(name)
		? ". There is an ordinary function with the same name, but aggregate function is expected here"
		: "";
	const hints = aggregateFunctionHints(name);
	const meant = hints.length > 0 ? `. Maybe you meant: [${hints.map((hint) => `'${hint}'`).join(",")}]` : "";
	return new DbError("UNKNOWN_AGGREGATE_FUNCTION", `Unknown aggregate function ${name}${extra}${meant}`);
}

/** Whether the name is that of an aggregate function, with or without combinators. */
export function isAggregateFunctionName(name: string): boolean {
	if (findAggregateFamily(name)) return true;
	const combinator = findCombinator(name);
	return combinator !== undefined && isAggregateFunctionName(name.slice(0, -combinator.suffix.length));
}

/** The function behind all combinators, with its properties as the planner needs them. */
export function aggregateProperties(name: string): { defaultWhenEmpty: boolean; dependsOnOrder: boolean; windowOnly: boolean } | undefined {
	const family = findAggregateFamily(name);
	if (family) {
		const { defaultWhenEmpty = false, dependsOnOrder = false, windowOnly = false } = family;
		return { defaultWhenEmpty, dependsOnOrder, windowOnly };
	}
	const combinator = findCombinator(name);
	if (!combinator || combinator.internal) return undefined;
	const nestedName = name.slice(0, -combinator.suffix.length);
	if (combinator.suffix !== "_time_weighted") return aggregateProperties(nestedName);
	const weighted = timeWeighted[nestedName.toLowerCase()];
	const properties = weighted && aggregateProperties(weighted);
	return properties ? { ...properties, dependsOnOrder: true } : undefined;
}

/** All suffixes, longest first. */
export function aggregateCombinators(): readonly { readonly name: string; readonly isInternal: boolean }[] {
	return combinators.map(({ suffix, internal }) => ({ name: suffix, isInternal: internal === true }));
}

const simpleFunctions =
	"any,any_last,min,max,sum,sum_with_overflow,group_bit_and,group_bit_or,group_bit_xor,sum_map,min_map,max_map," +
	"group_array_array,group_array_last_array,group_uniq_array_array,sum_mapped_arrays,min_mapped_arrays,max_mapped_arrays";

function checkSimple(aggregate: AggregateFunction): void {
	if (simpleFunctions.split(",").includes(aggregate.name)) return;
	throw new DbError("BAD_ARGUMENTS", `Unsupported aggregate function ${aggregate.name}, supported functions are ${simpleFunctions}`);
}

function simpleType(
	storage: DataType,
	aggregate: AggregateFunction,
	argumentTypes: readonly DataType[],
	parameters: readonly Value[],
): DataType {
	const args = parameters.length > 0 ? `(${parameters.map(parameterText).join(", ")})` : "";
	const name = [aggregate.name + args, ...argumentTypes.map((type) => type.name)].join(", ");
	return withCustomName(storage, `simple_aggregate_function(${name})`, {
		kind: "simple_aggregate_function",
		functionName: aggregate.name,
		parameters,
		argumentTypes,
	});
}

/** Makes `simple_aggregate_function(name(parameters), types…)`: the type of the first argument under another name. */
export function simpleAggregateFunctionType(name: string, argumentTypes: readonly DataType[], parameters: readonly Value[] = []): DataType {
	const aggregate = getAggregateFunction(name, argumentTypes, parameters);
	checkSimple(aggregate);
	const storage = argumentTypes[0]!;
	const plain = storage instanceof LowCardinalityType ? storage.nested : storage;
	if (!aggregate.resultType.equals(plain)) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`Incompatible data types between aggregate function '${aggregate.name}' ` +
				`which returns ${aggregate.resultType.name} and column storage type ${storage.name}`,
		);
	}
	return simpleType(storage, aggregate, argumentTypes, parameters);
}
