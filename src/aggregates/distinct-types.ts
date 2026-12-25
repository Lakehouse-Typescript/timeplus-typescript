/** `distinct_dynamic_types`, `distinct_json_paths` and `distinct_json_paths_and_types` */
import type { ArrayBuilder, Column, ColumnBuilder, ColumnObject, ColumnVariant, MapBuilder, TupleBuilder } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { ArrayType, type DataType, type JsonType, MapType, types } from "../types/index.ts";
import { LibcxxMap } from "./hash-map-order.ts";
import { BoundAggregate, type Call, defineAggregate, illegalType, noParameters, type RowStep, wrongCount } from "./support.ts";

type Names = LibcxxMap<true>;

const MOST = 0xffffff;

function addName(names: Names, name: string): void {
	if (!names.get(name)) names.add(name, true);
}

function addNames(names: Names, other: Names): void {
	for (const [name] of other.entries()) addName(names, name as string);
}

const sorted = (names: LibcxxMap<unknown>): string[] => Array.from(names.entries(), ([name]) => name as string).sort();

function readSize(input: ByteReader, what = ""): number {
	const size = input.varUInt64();
	if (size > BigInt(MOST)) fail("TOO_LARGE_ARRAY_SIZE", `Too large array size${what} (maximum: ${MOST}): ${size}`);
	return Number(size);
}

function writeNames(names: Names, output: ByteWriter): void {
	output.varUInt(names.size);
	for (const [name] of names.entries()) output.string(name as string);
}

function appendNames(names: Names, output: ArrayBuilder): void {
	for (const name of sorted(names)) output.data.append(name);
	output.commit();
}

/** Functions that collect names. */
abstract class NamesFunction extends BoundAggregate<Names> {
	readonly resultType: DataType = new ArrayType(types.string);
	/** Whether tables get their size at once when they are read. */
	protected abstract readonly reserves: boolean;

	create(): Names {
		return new LibcxxMap();
	}
	merge(state: Names, other: Names): void {
		addNames(state, other);
	}
	result(state: Names, output: ColumnBuilder): void {
		appendNames(state, output as ArrayBuilder);
	}
	serialize(state: Names, output: ByteWriter): void {
		writeNames(state, output);
	}
	deserialize(input: ByteReader): Names {
		const size = readSize(input);
		const state = this.create();
		if (this.reserves) state.reserve(size);
		for (let i = 0; i < size; i++) addName(state, input.string());
		return state;
	}
	override clone(state: Names): Names {
		return state.clone(() => true);
	}
}

class DynamicTypesFunction extends NamesFunction {
	protected readonly reserves = true;

	bind(args: readonly Column[]): RowStep<Names> {
		const column = args[0] as ColumnVariant;
		return (state, row) => {
			const type = column.typeAt(row);
			if (type !== undefined) addName(state, type);
		};
	}
}

class JsonPathsFunction extends NamesFunction {
	protected readonly reserves = false;

	bind(args: readonly Column[]): RowStep<Names> {
		const column = args[0] as ColumnObject;
		const typed = [...column.typedPaths.keys()];
		const dynamic = [...column.dynamicPaths];
		const { sharedPaths, sharedData } = column;
		return (state, row) => {
			for (const path of typed) addName(state, path);
			for (const [path, values] of dynamic) if (!values.isNullAt(row)) addName(state, path);
			for (let i = sharedData.offsets[row]!; i < sharedData.offsets[row + 1]!; i++) addName(state, sharedPaths.get(i));
		};
	}
}

/** For each path the names of the types that its values have. */
type PathTypes = LibcxxMap<Names>;

function typesOf(state: PathTypes, path: string): Names {
	let names = state.get(path);
	if (!names) {
		names = new LibcxxMap();
		state.add(path, names);
	}
	return names;
}

class JsonPathsAndTypesFunction extends BoundAggregate<PathTypes> {
	readonly resultType = new MapType(types.string, new ArrayType(types.string));

	create(): PathTypes {
		return new LibcxxMap();
	}

	bind(args: readonly Column[]): RowStep<PathTypes> {
		const column = args[0] as ColumnObject;
		const typed = Array.from((this.argumentTypes[0] as JsonType).typedPaths, ([path, type]) => [path, type.name] as const);
		const dynamic = [...column.dynamicPaths];
		const { sharedPaths, sharedData } = column;
		return (state, row) => {
			for (const [path, type] of typed) addName(typesOf(state, path), type);
			for (const [path, values] of dynamic) {
				const type = values.typeAt(row);
				if (type !== undefined) addName(typesOf(state, path), type);
			}
			for (let i = sharedData.offsets[row]!; i < sharedData.offsets[row + 1]!; i++) {
				addName(typesOf(state, sharedPaths.get(i)), column.sharedValueAt(i).typeAt(0)!);
			}
		};
	}

	merge(state: PathTypes, other: PathTypes): void {
		for (const [path, names] of other.entries()) addNames(typesOf(state, path as string), names);
	}

	result(state: PathTypes, output: ColumnBuilder): void {
		const entries = (output as MapBuilder).nested;
		const tuple = entries.data as TupleBuilder;
		for (const path of sorted(state)) {
			tuple.elements[0]!.append(path);
			appendNames(state.get(path)!, tuple.elements[1] as ArrayBuilder);
			tuple.commit();
		}
		entries.commit();
	}

	serialize(state: PathTypes, output: ByteWriter): void {
		output.varUInt(state.size);
		for (const [path, names] of state.entries()) {
			output.string(path as string);
			writeNames(names, output);
		}
	}

	deserialize(input: ByteReader): PathTypes {
		const size = readSize(input, " for paths");
		const state = this.create();
		state.reserve(size);
		for (let i = 0; i < size; i++) {
			const path = input.string();
			const count = readSize(input, " for types");
			const names = typesOf(state, path);
			names.reserve(count);
			for (let n = 0; n < count; n++) addName(names, input.string());
		}
		return state;
	}

	override clone(state: PathTypes): PathTypes {
		return state.clone((names) => names.clone(() => true));
	}
}

function check(call: Call, id: string, wanted: string): DataType[] {
	const { name, types: argumentTypes } = call;
	noParameters(call);
	if (argumentTypes.length !== 1) {
		wrongCount(
			`Incorrect number of arguments for aggregate function ${name}. Expected single argument with type ${wanted}, got ${argumentTypes.length} arguments`,
		);
	}
	const [type] = argumentTypes as [DataType];
	if (type.id !== id) illegalType(`Illegal type ${type.name} of argument for aggregate function ${name}. Expected type ${wanted}`);
	return [type];
}

export function registerDistinctTypes(): void {
	defineAggregate("distinct_dynamic_types", (call) => new DynamicTypesFunction("distinctDynamicTypes", check(call, "dynamic", "Dynamic")));
	defineAggregate("distinct_json_paths", (call) => new JsonPathsFunction("distinctJSONPaths", check(call, "json", "JSON")));
	defineAggregate(
		"distinct_json_paths_and_types",
		(call) => new JsonPathsAndTypesFunction("distinctJSONPathsAndTypes", check(call, "json", "JSON")),
	);
}
