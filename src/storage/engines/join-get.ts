import { DbError } from "../../common/errors.ts";
import {
	type Argument,
	type ArgumentInfo,
	constantValue,
	type FunctionContext,
	type FunctionDefinition,
	registerFunctions,
} from "../../functions/function.ts";
import { QueryContext } from "../../interpreter/context.ts";
import { positionOf } from "../../processors/join/join.ts";
import { adaptColumn } from "../../processors/join/keys.ts";
import { type DataType, makeNullable, removeLowCardinality, removeNullable } from "../../types/index.ts";
import { JoinTable } from "./join.ts";

const plain = (type: DataType) => removeNullable(removeLowCardinality(type));

function constantText(argument: ArgumentInfo | Argument, position: string): string {
	const value = constantValue(argument);
	if (typeof value === "string" && argument.type.id === "string") return value;
	const message = `Illegal type ${argument.type.name} of ${position} argument of function joinGet, expected a const string.`;
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

function findJoin(text: string, context: FunctionContext): JoinTable {
	if (!(context instanceof QueryContext)) throw new DbError("NOT_IMPLEMENTED", "There are no tables here");
	// The whole query takes the same table, even if somebody drops it.
	const key = `join_get ${text}`;
	const known = context.storage.get(key);
	if (known) return known as JoinTable;
	const dot = text.indexOf(".");
	const id = dot < 0 ? { database: context.currentDatabase, name: text } : { database: text.slice(0, dot), name: text.slice(dot + 1) };
	const table = context.catalog.get(id);
	context.use(table);
	if (table instanceof JoinTable) {
		context.storage.set(key, table);
		return table;
	}
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Stream ${text} should have engine StorageJoin`);
}

/** Looks a value up in a table with the engine `Join`: `join_get(table, 'column', key, …)`. */
function defineJoinGet(name: string, orNull: boolean): FunctionDefinition {
	return {
		name,
		anyCase: true,
		category: "Other",
		ownNulls: true,
		ownLowCardinality: true,
		constantArguments: [0, 1],
		returnType(args, context) {
			if (args.length < 3) {
				const message = `Number of arguments for function '${name}' doesn't match: passed ${args.length}, should be greater or equal to 3`;
				throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", message);
			}
			const table = findJoin(constantText(args[0]!, "first"), context);
			const column = constantText(args[1]!, "second");
			const { keys, side } = table;
			const nullable = orNull || table.join.useNulls;
			if (args.length - 2 !== keys.length) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function joinGet${nullable ? "OrNull" : ""} doesn't match: passed, should be equal to ${args.length - 2}`,
				);
			}
			for (const [i, key] of keys.entries()) {
				const [found, needed] = [plain(args[i + 2]!.type), plain(side.header[positionOf(side.header, key)]!.type)];
				if (found.equals(needed)) continue;
				const message = `Type mismatch in joinGet key ${i}: found type ${found.name}, while the needed type is ${needed.name}`;
				throw new DbError("TYPE_MISMATCH", message);
			}
			const own = keys.includes(column) ? undefined : side.header.find((one) => one.name === column);
			if (!own) throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `StorageJoin doesn't contain column ${column}`);
			return nullable ? makeNullable(own.type) : own.type;
		},
		execute(args, resultType, rows, context) {
			const table = findJoin(constantText(args[0]!, "first"), context);
			const { side, join } = table;
			if (join.kind !== "left" || (join.strictness !== "any" && join.strictness !== "right_any")) {
				throw new DbError("INCOMPATIBLE_TYPE_OF_JOIN", "joinGet only supports StorageJoin of type Left Any");
			}
			const position = positionOf(side.header, constantText(args[1]!, "second"));
			const keys = args.slice(2).map(({ column }) => column);
			const found = side.find(keys, rows);
			const none = side.rows.rows;
			const { type } = side.header[position]!;
			const column = adaptColumn(side.rows.columns[position]!, type, resultType);
			if (resultType.id !== "nullable") return column.gather(found);
			return column.gather(Int32Array.from(found, (row) => (row === none ? -1 : row)));
		},
	};
}

registerFunctions(defineJoinGet("join_get", false), defineJoinGet("join_get_or_null", true));
