import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { FunctionContext } from "../functions/function.ts";
import { columnName } from "../parser/index.ts";
import { ActionsDag, arrayJoinElement } from "./actions.ts";
import type { TableJoin } from "./table-join.ts";

/** One of the steps that a query goes through, while it is worked out which columns each of them has to give to the next. */
export abstract class ChainStep {
	/** Columns that were added in front of the step, beside those of the step before. */
	additionalInput: ReadonlySet<string> = new Set();
	/** Columns that must come out. True if nothing after the step needs the column, so that it can be dropped there. */
	readonly requiredOutput = new Map<string, boolean>();

	require(name: string): void {
		this.requiredOutput.set(name, true);
	}

	abstract get required(): Header;
	abstract get result(): Header;
	/** Leaves out what is not in `names`. */
	abstract finalize(names: ReadonlySet<string>): void;
	/** Drops columns of the input that the step does not take. */
	projectInput(): void {}
}

export class ExpressionChainStep extends ChainStep {
	readonly actions: ActionsDag;

	constructor(actions: ActionsDag) {
		super();
		this.actions = actions;
	}

	get required(): Header {
		return this.actions.required;
	}

	get result(): Header {
		return this.actions.outputs;
	}

	finalize(names: ReadonlySet<string>): void {
		// Once the names of the result are given, there is nothing to leave out.
		if (this.actions.isProjected) return;
		this.actions.keepOutputs(names);
		this.actions.removeUnused();
	}

	override projectInput(): void {
		this.actions.projectsInput = true;
	}
}

export class ArrayJoinChainStep extends ChainStep {
	readonly columns: ReadonlySet<string>;
	#required: Header;
	#result: Header;

	constructor(columns: ReadonlySet<string>, input: Header) {
		super();
		this.columns = columns;
		this.#required = input;
		this.#result = input.map((column): NameAndType => {
			if (!columns.has(column.name)) return column;
			const type = arrayJoinElement(column.type);
			if (!type) throw new DbError("TYPE_MISMATCH", "ARRAY JOIN requires array or map argument");
			return { name: column.name, type };
		});
	}

	get required(): Header {
		return this.#required;
	}

	get result(): Header {
		return this.#result;
	}

	finalize(names: ReadonlySet<string>): void {
		const stays = ({ name }: NameAndType): boolean => this.columns.has(name) || names.has(name);
		this.#required = this.#required.filter(stays);
		this.#result = this.#result.filter(stays);
	}
}

export class JoinChainStep extends ChainStep {
	readonly join: TableJoin;
	#required: Header;
	#result: Header;

	constructor(join: TableJoin, input: Header) {
		super();
		this.join = join;
		this.#required = input;
		this.#result = join.resultColumns(input, true);
	}

	get required(): Header {
		return this.#required;
	}

	get result(): Header {
		return this.#result;
	}

	finalize(names: ReadonlySet<string>): void {
		const needed = new Set(names);
		for (const { leftKeys, leftCondition } of this.join.clauses) {
			for (const key of leftKeys) needed.add(key);
			if (leftCondition) needed.add(columnName(leftCondition));
		}
		this.#required = this.#required.filter(({ name }) => needed.has(name));
		for (const { name } of this.join.addedColumns) needed.add(name);
		this.#result = this.#result.filter(({ name }) => needed.has(name));
	}
}

/** Steps where each takes what the one before gives. They are built from left to right and then cut down from right to left. */
export class ActionsChain {
	readonly context: FunctionContext;
	readonly steps: ChainStep[] = [];

	constructor(context: FunctionContext) {
		this.context = context;
	}

	/** The last step. If there is none yet, one that starts with the given columns. */
	lastStep(columns: Header): ExpressionChainStep {
		if (this.steps.length === 0) this.steps.push(new ExpressionChainStep(new ActionsDag(this.context, columns)));
		return this.steps.at(-1) as ExpressionChainStep;
	}

	get last(): ChainStep {
		const last = this.steps.at(-1);
		if (!last) throw new DbError("LOGICAL_ERROR", "Empty ExpressionActionsChain");
		return last;
	}

	get lastActions(): ActionsDag {
		return (this.last as ExpressionChainStep).actions;
	}

	/** Starts a new step. Columns in `notConstant` can have other values there, even if they are constant now. */
	addStep(notConstant?: ReadonlySet<string>): void {
		const columns = this.last.result.map(({ name, type, constant }): NameAndType => {
			return constant && !notConstant?.has(name) ? { name, type, constant } : { name, type };
		});
		this.steps.push(new ExpressionChainStep(new ActionsDag(this.context, columns)));
	}

	finalize(): void {
		const { steps } = this;
		for (let i = steps.length - 1; i >= 0; i--) {
			const { requiredOutput } = steps[i]!;
			const names = new Set(requiredOutput.keys());
			const next = steps[i + 1];
			for (const { name } of next?.required ?? []) {
				if (next!.additionalInput.has(name)) continue;
				if (requiredOutput.has(name)) requiredOutput.set(name, false);
				else names.add(name);
			}
			steps[i]!.finalize(names);
		}
		for (let i = 1; i < steps.length; i++) {
			const step = steps[i]!;
			// Without any columns the number of rows would be lost.
			if (step.result.length > 0 && steps[i - 1]!.result.length > step.required.length) step.projectInput();
		}
	}

	clear(): void {
		this.steps.length = 0;
	}
}
