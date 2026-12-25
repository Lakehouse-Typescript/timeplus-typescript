import { type Column, ColumnArray, ColumnConst, ColumnMap, type ColumnTuple, concatColumns } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	ArrayType,
	type DataType,
	FunctionType,
	isArray,
	isMap,
	isStringOrFixedString,
	isTuple,
	MapType,
	TupleType,
} from "../../types/index.ts";
import { callFunction, getFunction, register } from "../core/define.ts";
import { type Argument, type ArgumentInfo, ColumnFunction, type FunctionContext, type FunctionDefinition } from "../function.ts";
import { searchFunction } from "./search.ts";
import { arraysOf, numberRows } from "./support.ts";

/** Functions of maps. Most of them run a function of arrays on the array of pairs that a map is, or on that of its keys. */

/** What a function of arrays sees in place of a map. */
type Part = "pairs" | "keys" | "values";

interface MapFunction {
	readonly name: string;
	readonly part: Part;
	/** The function of arrays. */
	readonly inner: string | FunctionDefinition;
	/** The name in errors, if it is another one. */
	readonly errorName?: string;
	/** The array that the inner function gives becomes a map again. */
	readonly givesMap?: boolean;
}

function partType(type: DataType, part: Part): DataType {
	if (!isMap(type)) return type;
	if (part === "pairs") return new ArrayType(new TupleType([type.key, type.value]));
	return new ArrayType(part === "keys" ? type.key : type.value);
}

function partColumn(column: Column, part: Part): Column {
	if (column instanceof ColumnConst) return new ColumnConst(partColumn(column.data, part), column.size);
	if (!(column instanceof ColumnMap)) return column;
	return part === "pairs" ? column.nested : new ColumnArray(column.offsets, part === "keys" ? column.keys : column.values);
}

function toMapType(type: DataType): MapType {
	const pair = isArray(type) ? type.nested : undefined;
	if (!pair || !isTuple(pair) || pair.elements.length !== 2) {
		throw new DbError("BAD_ARGUMENTS", `Expected array(tuple(key, value)) type, got ${type.name}`);
	}
	return new MapType(pair.elements[0]!, pair.elements[1]!);
}

function toMapColumn(column: Column): Column {
	return column instanceof ColumnConst ? new ColumnConst(toMapColumn(column.data), column.size) : new ColumnMap(column as ColumnArray);
}

function mapFunction({ name, part, inner, givesMap = false, errorName = name }: MapFunction): FunctionDefinition {
	const find = (): FunctionDefinition => (typeof inner === "string" ? getFunction(inner) : inner);
	const checkMaps = (list: readonly (DataType | undefined)[]): void => {
		if (list.some((type) => type && isMap(type))) return;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Function ${errorName} requires at least one argument of type Map`);
	};
	const infos = (args: readonly ArgumentInfo[]): ArgumentInfo[] =>
		args.map(({ type, constant, ...rest }) => ({
			...rest,
			type: partType(type, part),
			constant: constant && partColumn(constant, part),
		}));
	return {
		name,
		cheap: true,
		lambdaParameters(known, counts) {
			checkMaps(known);
			return find().lambdaParameters!(
				known.map((type) => type && partType(type, part)),
				counts,
			);
		},
		returnType(args, context) {
			if (args.length === 0) {
				throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function ${name} requires at least one argument, passed 0`);
			}
			checkMaps(args.map(({ type }) => type));
			const type = find().returnType(infos(args), context);
			return givesMap ? toMapType(type) : type;
		},
		execute(args, resultType, rows, context) {
			const parts = args.map((argument) => ({
				...argument,
				type: partType(argument.type, part),
				column: partColumn(argument.column, part),
			}));
			const column = find().execute(parts, givesMap ? partType(resultType, "pairs") : resultType, rows, context);
			return givesMap ? toMapColumn(column) : column;
		},
	};
}

/** `map_keys` and `map_values` */
function subcolumnFunction(name: string, part: Part): FunctionDefinition {
	const inner: FunctionDefinition = { name, returnType: ([map]) => map!.type, execute: ([map]) => map!.column };
	return { ...mapFunction({ name, part, inner }), arity: 1 };
}

/** Functions that look for keys that match a pattern of `LIKE`. */
function keyLikeFunction(name: string, innerName: string, givesMap: boolean): FunctionDefinition {
	const inner = mapFunction({ name, part: "pairs", inner: innerName, givesMap });
	const wrongType = (message: string): never => {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
	};
	/** The lambda `(key, value) -> key like pattern`. */
	function lambda(map: MapType, pattern: Argument, rows: number, context: FunctionContext): Argument {
		const like = (args: readonly Argument[], count: number): Argument => callFunction("like", [args[1]!, args[0]!], count, context);
		const type = like([pattern, { name: "", type: map.key, column: map.key.createColumn() }], 0).type;
		const column = new ColumnFunction(rows, [pattern], 2, type, (args, count) => like(args, count).column);
		return { name: "", type: new FunctionType([map.key, map.value], type), column };
	}
	return {
		name,
		cheap: true,
		returnType(args, context) {
			if (args.length !== 2) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 2`,
				);
			}
			const [map, pattern] = args as [ArgumentInfo, ArgumentInfo];
			if (!isMap(map.type)) return wrongType(`First argument for function ${name} must be a Map`);
			if (!isStringOrFixedString(pattern.type)) wrongType(`Second argument for function ${name} must be String or FixedString`);
			if (!isStringOrFixedString(map.type.key)) wrongType(`Key type of map for function ${name} must be String or FixedString`);
			const { type } = lambda(map.type, { ...pattern, column: pattern.type.createColumn() }, 0, context);
			return inner.returnType([{ name: "", type }, map], context);
		},
		execute([map, pattern], resultType, rows, context) {
			return inner.execute([lambda(map!.type as MapType, pattern!, rows, context), map!], resultType, rows, context);
		},
	};
}

/** All entries of the first map whose keys are not in the second one, and then the second one. */
const mapUpdate: FunctionDefinition = {
	name: "map_update",
	arity: 2,
	returnType([first, second]) {
		const [a, b] = [first!.type, second!.type];
		if (!isMap(a) || !isMap(b)) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "The two arguments for function map_update must be both Map type");
		}
		if (!a.equals(b)) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "The Key And Value type of Map for function map_update must be the same");
		}
		return new MapType(a.key, a.value);
	},
	execute(args, resultType, rows) {
		const [a, b] = args.map(({ column }) => arraysOf((column.full() as ColumnMap).nested)) as [ColumnArray, ColumnArray];
		const all = concatColumns([a.data, b.data]) as ColumnTuple;
		const { groups, count } = numberRows([all.elements[0]!], [(resultType as MapType).key], all.size);
		const lastSeen = new Uint32Array(count);
		const offsets = new Uint32Array(rows + 1);
		const taken = new Uint32Array(all.size);
		let at = 0;
		for (let row = 0; row < rows; row++) {
			const start = a.data.size + b.offsets[row]!;
			const end = a.data.size + b.offsets[row + 1]!;
			for (let i = start; i < end; i++) lastSeen[groups[i]!] = row + 1;
			for (let i = a.offsets[row]!; i < a.offsets[row + 1]!; i++) if (lastSeen[groups[i]!] !== row + 1) taken[at++] = i;
			for (let i = start; i < end; i++) taken[at++] = i;
			offsets[row + 1] = at;
		}
		return new ColumnMap(new ColumnArray(offsets, all.gather(taken.subarray(0, at))));
	},
};

register(
	mapFunction({ name: "map_concat", part: "pairs", inner: "array_concat", givesMap: true }),
	mapFunction({ name: "map_filter", part: "pairs", inner: "array_filter", givesMap: true }),
	mapFunction({ name: "map_apply", part: "pairs", inner: "array_map", givesMap: true }),
	mapFunction({ name: "map_sort", part: "pairs", inner: "array_sort", givesMap: true }),
	mapFunction({ name: "map_reverse_sort", part: "pairs", inner: "array_reverse_sort", givesMap: true }),
	mapFunction({ name: "map_exists", part: "pairs", inner: "array_exists" }),
	mapFunction({ name: "map_all", part: "pairs", inner: "array_all" }),
	{
		...mapFunction({
			name: "map_contains",
			part: "keys",
			inner: searchFunction({ name: "map_contains", goal: "first", isTest: true }),
			errorName: "map_keys",
		}),
		arity: 2,
	},
	subcolumnFunction("map_keys", "keys"),
	subcolumnFunction("map_values", "values"),
	keyLikeFunction("map_contains_key_like", "array_exists", false),
	keyLikeFunction("map_extract_key_like", "array_filter", true),
	mapUpdate,
);
