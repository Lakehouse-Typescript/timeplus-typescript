import type { Value } from "../../columns/index.ts";
import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { convertValue, convertValueOrThrow, valueToText } from "../../interpreter/convert-value.ts";
import { evaluateConstant, stringArgument } from "../../interpreter/evaluate.ts";
import type { Expression, FunctionCall } from "../../parser/ast.ts";
import { type DataType, isTuple, types } from "../../types/index.ts";
import { getLeastSupertype } from "../../types/supertype.ts";
import { ColumnsDescription } from "../columns.ts";
import { NullTable } from "../engines/null.ts";
import { columnsFromText } from "../make-columns.ts";
import { metadataOf, RowsTable } from "../rows-table.ts";
import { NumbersTable } from "../system/numbers.ts";
import { ZerosTable } from "../system/zeros.ts";
import type { TableId } from "../table.ts";
import { registerTableFunctions, type TableFunction } from "./registry.ts";

/** Tables of table functions belong to no database. */
export const functionId = (call: FunctionCall): TableId => ({ database: "_table_function", name: call.name });

async function wholeNumber(node: Expression, context: QueryContext): Promise<bigint> {
	const { value, type } = await evaluateConstant(node, context);
	if (!type.isNumber || type.id.startsWith("decimal")) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} expression, must be numeric type`);
	}
	const number = convertValue(value, type, types.uint64);
	if (number === null) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `The value ${valueToText(value, type)} is not representable as uint64`);
	}
	return BigInt(number as bigint);
}

const numbers = (name: string, manyThreads: boolean): TableFunction => ({
	name,
	allowReadonly: true,
	readsArgumentsLate: true,
	async execute(call, context) {
		const { args } = call;
		if (args.length !== 1 && args.length !== 2) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Table function '${name}' requires 'length' or 'offset, length'.`);
		}
		const values: bigint[] = [];
		for (const arg of args) values.push(await wholeNumber(arg, context));
		const limit = values.pop()!;
		return new NumbersTable(functionId(call), { offset: values[0] ?? 0n, limit, manyThreads });
	},
});

const zeros = (name: string, manyThreads: boolean): TableFunction => ({
	name,
	allowReadonly: true,
	readsArgumentsLate: true,
	async execute(call, context) {
		if (call.args.length !== 1) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function '${name}' requires 'limit'.`);
		return new ZerosTable(functionId(call), Number(await wholeNumber(call.args[0]!, context)), manyThreads);
	},
});

/** Columns that the first argument of `values` describes, if it does. */
async function columnsOfValues({ args }: FunctionCall, context: QueryContext): Promise<ColumnsDescription | undefined> {
	const [first] = args;
	if (args.length < 2 || first?.kind !== "literal" || first.value.type !== "string") return undefined;
	try {
		return await columnsFromText(first.value.value, context);
	} catch {
		return undefined;
	}
}

const partsOf = (value: Value, type: DataType): { values: readonly Value[]; types: readonly DataType[] } =>
	isTuple(type) ? { values: value as Value[], types: type.elements } : { values: [value], types: [type] };

const values: TableFunction = {
	name: "values",
	anyCase: true,
	allowReadonly: true,
	readsArgumentsLate: true,
	async execute(call, context) {
		const { args } = call;
		if (args.length === 0) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function 'values' requires at least 1 argument");
		let columns = await columnsOfValues(call, context);
		const rows: { value: Value; type: DataType }[] = [];
		for (const arg of columns ? args.slice(1) : args) rows.push(await evaluateConstant(arg, context));
		if (!columns) {
			const lists = rows.map(({ value, type }) => partsOf(value, type).types);
			if (lists.some((list) => list.length !== lists[0]!.length)) {
				throw new DbError(
					"CANNOT_EXTRACT_STREAM_STRUCTURE",
					"Cannot determine common structure for values function arguments: the amount of columns is differ for different arguments",
				);
			}
			columns = ColumnsDescription.of(
				lists[0]!.map((_, i) => ({ name: `c${i + 1}`, type: lists.map((list) => list[i]!).reduce((a, b) => getLeastSupertype([a, b])) })),
			);
		}
		const header = columns.ordinary.map(({ name, type }) => ({ name, type }));
		const cells: Value[][] = header.map(() => []);
		for (const { value, type } of rows) {
			let parts = { values: [value] as readonly Value[], types: [type] as readonly DataType[] };
			if (header.length !== 1) {
				if (!isTuple(type)) {
					throw new DbError(
						"BAD_ARGUMENTS",
						"Function VALUES requires all but first argument (rows specification) to be either tuples or single values",
					);
				}
				parts = partsOf(value, type);
				if (parts.values.length !== header.length) throw new DbError("BAD_ARGUMENTS", "Values size should match with number of columns");
			}
			for (const [i, column] of header.entries()) {
				cells[i]!.push(convertValueOrThrow(parts.values[i]!, parts.types[i]!, column.type));
			}
		}
		const block = new Block(
			header.map(({ name, type }, i) => ({ name, type, column: type.columnOf(cells[i]!) })),
			rows.length,
		);
		return new RowsTable(functionId(call), columns, block);
	},
};

const empty: TableFunction = {
	name: "null",
	allowReadonly: true,
	async execute(call, context) {
		if (call.args.length !== 1) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function 'null' requires 'structure' argument or empty argument");
		}
		const columns = await columnsFromText(await stringArgument(call.args[0]!, "structure", context), context);
		return new NullTable(functionId(call), metadataOf(columns));
	},
};

registerTableFunctions(
	numbers("numbers", false),
	numbers("numbers_mt", true),
	zeros("zeros", false),
	zeros("zeros_mt", true),
	values,
	empty,
);
