import { type Column, ColumnConst, type Value } from "../../columns/index.ts";
import {
	type Argument,
	type ArgumentInfo,
	executeFunction,
	type FunctionContext,
	type FunctionDefinition,
	resolveReturnType,
} from "../../functions/function.ts";
import { castFunction } from "../../interpreter/cast.ts";
import { type DataType, types } from "../../types/index.ts";
import { isValue, printValue, type Range } from "./fields.ts";

/** A function with one argument that changes, and maybe one that is constant. */
export class FunctionStep {
	readonly definition: FunctionDefinition;
	readonly argument: DataType;
	readonly result: DataType;
	readonly constant: { readonly column: Column; readonly type: DataType; readonly first: boolean } | undefined;
	readonly #infos: readonly ArgumentInfo[];
	readonly #context: FunctionContext;
	readonly #values = new Map<Value, Value>();

	constructor(definition: FunctionDefinition, argument: DataType, context: FunctionContext, constant?: FunctionStep["constant"]) {
		this.definition = definition;
		this.argument = argument;
		this.constant = constant;
		this.#context = context;
		const infos: ArgumentInfo[] = [{ type: argument, name: "" }];
		if (constant) {
			const info = { type: constant.type, name: "", constant: constant.column };
			if (constant.first) infos.unshift(info);
			else infos.push(info);
		}
		this.#infos = infos;
		this.result = resolveReturnType(definition, infos, context);
	}

	/** `_cast` to a type. */
	static cast(from: DataType, to: DataType, context: FunctionContext): FunctionStep {
		return new CastStep(castFunction(), from, context, { column: types.string.columnOf([to.name]), type: types.string, first: false });
	}

	/** True if anything is known about how the function changes the order of values. */
	get hasMonotonicity(): boolean {
		return this.definition.monotonicity !== undefined;
	}

	/** How the function changes the order between two values; null stands for no bound. Undefined if it may mix them up. */
	monotonicity(left: Value, right: Value): { increasing: boolean; always?: boolean } | undefined {
		return this.definition.monotonicity?.(this.argument, left, right, this.#infos);
	}

	runColumn(column: Column, rows: number): Column {
		const args: Argument[] = this.#infos.map(({ type, constant }) => ({
			type,
			name: "",
			column: constant ? new ColumnConst(constant, rows) : column,
		}));
		return executeFunction(this.definition, args, this.result, rows, this.#context).full();
	}

	run(value: Value): Value {
		if (Array.isArray(value)) return this.runColumn(this.argument.columnOf([value]), 1).get(0);
		let result = this.#values.get(value);
		if (result === undefined) {
			result = this.runColumn(this.argument.columnOf([value]), 1).get(0);
			if (this.#values.size > 10_000) this.#values.clear();
			this.#values.set(value, result);
		}
		return result;
	}

	/** What stands before and after the argument in the text of a call. */
	get text(): readonly [before: string, after: string] {
		const { constant } = this;
		const { name } = this.definition;
		if (!constant) return [`${name}(`, ")"];
		const value = printValue(constant.column.get(0), constant.type);
		return constant.first ? [`${name}(${value}, `, ")"] : [`${name}(`, `, ${value})`];
	}
}

class CastStep extends FunctionStep {
	override get text(): readonly [before: string, after: string] {
		return [`${this.definition.name}(`, ")"];
	}
}

/** Applies functions one after the other to a range. Undefined if one of them may change the order of values in it. */
export function applyChain(range: Range, steps: readonly FunctionStep[], singlePoint: boolean): Range | undefined {
	for (const step of steps) {
		const known = singlePoint
			? { increasing: true }
			: step.monotonicity(isValue(range.left) ? range.left : null, isValue(range.right) ? range.right : null);
		if (!known) return undefined;
		range = range.map((value) => step.run(value));
		if (!known.increasing) range = range.reversed();
	}
	return range;
}
