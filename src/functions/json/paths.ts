/** Paths of the values in json columns. */
import { ColumnArray, ColumnMap, type ColumnObject, type ColumnVariant, comparePaths, StringBuilder } from "../../columns/index.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { decodeDataType } from "../../serialization/binary-types.ts";
import { ArrayType, isJson, type JsonType, MapType, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";

type Which = "all" | "dynamic" | "shared";

/** A path that has a column of its own. */
interface PathColumn {
	readonly path: Uint8Array;
	/** Of a path with a declared type. */
	readonly typeName: Uint8Array;
	/** Of a path without one. */
	readonly values: ColumnVariant | undefined;
}

function pathColumns({ typedPaths, dynamicPaths }: ColumnObject, type: JsonType, which: Which): PathColumn[] {
	const nothing = new Uint8Array(0);
	const typed = which === "all" ? [...typedPaths.keys()] : [];
	const list = [
		...typed.map((path) => ({ path, typeName: stringToBytes(type.typedPaths.get(path)!.name), values: undefined })),
		...(which === "shared" ? [] : Array.from(dynamicPaths, ([path, values]) => ({ path, typeName: nothing, values }))),
	];
	return list.sort((a, b) => comparePaths(a.path, b.path)).map((entry) => ({ ...entry, path: stringToBytes(entry.path) }));
}

/** True if `path` stands before the string `[start, end)`. */
function isBefore(path: Uint8Array, chars: Uint8Array, start: number, end: number): boolean {
	const length = Math.min(path.length, end - start);
	for (let i = 0; i < length; i++) if (path[i] !== chars[start + i]) return path[i]! < chars[start + i]!;
	return path.length < end - start;
}

/** Collects the paths of each row in their order, and the names of the types if `names` is there. */
function collect(column: ColumnObject, type: JsonType, which: Which, paths: StringBuilder, names: StringBuilder | undefined): Uint32Array {
	const own = pathColumns(column, type, which);
	const namesOfTypes = own.map(({ values }) => values?.types.map(stringToBytes) ?? []);
	const { sharedPaths, sharedValues, sharedData, size } = column;
	const offsets = new Uint32Array(size + 1);
	const addOwn = (index: number, row: number): void => {
		const { path, typeName, values } = own[index]!;
		if (values?.isNullAt(row)) return;
		paths.appendBytes(path);
		names?.appendBytes(values ? namesOfTypes[index]![values.discriminators[row]!]! : typeName);
	};
	for (let row = 0; row < size; row++) {
		let next = 0;
		if (which !== "dynamic") {
			for (let i = sharedData.offsets[row]!; i < sharedData.offsets[row + 1]!; i++) {
				let typeName = "";
				if (names) {
					const found = decodeDataType(new ByteReader(sharedValues.chars, sharedValues.offsets[i]!, sharedValues.offsets[i + 1]!));
					if (found.id === "nothing") continue;
					typeName = found.name;
				}
				const start = sharedPaths.offsets[i]!;
				const end = sharedPaths.offsets[i + 1]!;
				while (next < own.length && isBefore(own[next]!.path, sharedPaths.chars, start, end)) addOwn(next++, row);
				paths.appendBytes(sharedPaths.chars, start, end);
				names?.append(typeName);
			}
		}
		while (next < own.length) addOwn(next++, row);
		offsets[row + 1] = paths.size;
	}
	return offsets;
}

function pathsFunction(name: string, which: Which, withTypes: boolean): FunctionDefinition {
	const wrong = (problem: string): DbError => new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function ${name} requires ${problem}`);
	const resultType = withTypes ? new MapType(types.string, types.string) : new ArrayType(types.string);
	return {
		name,
		arity: 1,
		category: "JSON",
		returnType([arg]) {
			if (!isJson(arg!.type)) throw wrong(`argument with type JSON, got: ${arg!.type.name}`);
			return resultType;
		},
		execute([arg]) {
			const paths = new StringBuilder();
			const names = withTypes ? new StringBuilder() : undefined;
			const offsets = collect(arg!.column.full() as ColumnObject, arg!.type as JsonType, which, paths, names);
			return names ? ColumnMap.from(offsets, paths.finish(), names.finish()) : new ColumnArray(offsets, paths.finish());
		},
	};
}

register(
	...(["all", "dynamic", "shared"] as const).flatMap((which) => {
		const name = `json_${which === "shared" ? "shared_data" : which}_paths`;
		return [pathsFunction(name, which, false), pathsFunction(`${name}_with_types`, which, true)];
	}),
);
