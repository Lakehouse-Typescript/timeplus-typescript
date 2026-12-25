import type { Column, Value } from "../columns/index.ts";
import type { ByteString } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { DataType, removeNullable, TupleType, type TypeId, types } from "../types/index.ts";

export type Path = readonly ByteString[];

interface Entry {
	readonly path: Path;
	type: DataType;
}

interface PathNode {
	readonly path: Path;
	readonly children: Map<ByteString, PathNode>;
	type?: DataType;
}

/** The paths of JSON objects and the types of their values, from which a tuple with names is made in the end. */
export class JsonPathsType extends DataType {
	readonly id = "json";
	readonly #entries = new Map<string, Entry>();

	get name(): string {
		return this.finish(false).name;
	}

	override get canBeNullable(): boolean {
		return false;
	}

	override get isComparable(): boolean {
		return false;
	}

	get isEmpty(): boolean {
		return this.#entries.size === 0;
	}

	set(path: Path, type: DataType): void {
		this.#entries.set(JSON.stringify(path), { path, type });
	}

	override equals(other: DataType): boolean {
		if (this === other) return true;
		if (!(other instanceof JsonPathsType) || this.#entries.size !== other.#entries.size) return false;
		for (const [key, { type }] of this.#entries) {
			const wanted = other.#entries.get(key)?.type;
			if (!wanted?.equals(type)) return false;
		}
		return true;
	}

	/** Takes over the paths of another object. `unify` tries to make the two types of a path equal; ends where that does not work. */
	merge(other: JsonPathsType, unify: (pair: DataType[]) => void): void {
		for (const [key, { path, type }] of other.#entries) {
			const known = this.#entries.get(key);
			if (!known) this.#entries.set(key, { path, type });
			else if (!known.type.equals(type)) {
				const pair = [known.type, type];
				unify(pair);
				known.type = pair[0]!;
				if (!known.type.equals(pair[1]!)) return;
			}
		}
	}

	/** The tuple for all paths. Where a path has both a value and paths below it, that is an error, or a string if so wished. */
	finish(stringForAmbiguous: boolean): DataType {
		if (this.isEmpty) {
			throw new DbError("ONLY_NULLS_WHILE_READING_SCHEMA", "Cannot infer named Tuple from JSON object because object is empty");
		}
		const root: PathNode = { path: [], children: new Map() };
		for (const { path, type } of this.#entries.values()) {
			let node = root;
			for (const name of path) {
				let next = node.children.get(name);
				if (!next) {
					next = { path: [...node.path, name], children: new Map() };
					node.children.set(name, next);
				}
				node = next;
			}
			node.type = type;
		}
		return typeOfNode(root, stringForAmbiguous);
	}

	createColumn(): Column {
		throw new DbError("NOT_IMPLEMENTED", "There are no columns of the paths of JSON objects");
	}

	defaultValue(): Value {
		return null;
	}
}

function typeOfNode({ path, children, type }: PathNode, stringForAmbiguous: boolean): DataType {
	if (children.size === 0) return type!;
	const names = [...children.keys()].sort((a, b) => (a < b ? -1 : 1));
	const tuple = new TupleType(
		names.map((name) => typeOfNode(children.get(name)!, stringForAmbiguous)),
		names,
	);
	if (!type || removeNullable(type).id === "nothing") return tuple;
	if (stringForAmbiguous) return types.string;
	const shown = path.join(".");
	throw new DbError(
		"INCORRECT_DATA",
		`JSON objects have ambiguous data: in some objects path '${shown}' has type '${type.name}' and in some - '${tuple.name}'. ` +
			"You can enable setting input_format_json_use_string_type_for_ambiguous_paths_in_named_tuples_inference_from_objects " +
			`to use String type for path '${shown}'`,
	);
}

/** Kinds of types that are treated alike when types of several values are made equal. */
export type Kind = TypeId | "json_paths";

export function fieldKind(type: DataType): Kind {
	if (type instanceof JsonPathsType) return "json_paths";
	return type.id === "bool" ? "uint8" : type.id;
}
