import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { ActionsDag } from "../interpreter/actions.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { SortDescription } from "./descriptions.ts";
import type { JsonMap } from "./json-text.ts";
import type { Operator } from "./operator.ts";
import { PipelineModel } from "./pipeline-model.ts";

/** What is known about the rows that a step gives. */
export interface PlanOutput {
	readonly header: Header;
	/** The rows never end. */
	readonly streaming: boolean;
	/** Order of the rows, if there is one. */
	readonly sorted?: { readonly columns: SortDescription; readonly scope: "chunk" | "stream" | "global" } | undefined;
	/** No two rows have the same values in these columns. */
	readonly distinct?: readonly string[] | undefined;
	/** Proton runs the step in one thread, whatever `max_threads` says. Seen in `EXPLAIN` and by some optimizations. */
	readonly singleStream?: boolean | undefined;
	/** The rows are split by these columns already. */
	readonly shuffledBy?: { readonly columns: readonly string[]; readonly kind: "light" | "substream" } | undefined;
}

/** Lines of `EXPLAIN`, indented by the caller. */
export type ExplainLines = string[];

/** A step of a query, before it runs. Steps form a tree whose leaves read from tables. */
export abstract class PlanStep {
	/** Name in `EXPLAIN`, for example `Filter`. */
	abstract readonly name: string;
	/** Shown in brackets behind the name. */
	description = "";
	inputs: PlanStep[];
	#known: { readonly inputs: readonly PlanOutput[] | undefined; readonly output: PlanOutput } | undefined;

	constructor(inputs: PlanStep[] = []) {
		this.inputs = inputs;
	}

	/** Worked out from the inputs as they are now, since optimizations change the tree. */
	get output(): PlanOutput {
		const known = this.#known;
		if (known && !known.inputs) return known.output;
		const inputs = this.inputs.map((input) => input.output);
		if (known?.inputs && known.inputs.length === inputs.length && known.inputs.every((input, i) => input === inputs[i]))
			return known.output;
		const output = this.computeOutput(inputs);
		this.#known = { inputs, output };
		return output;
	}

	/** Gives {@link output}, which keeps the result for as long as the inputs give the same. */
	protected computeOutput(_inputs: readonly PlanOutput[]): PlanOutput {
		throw new DbError("LOGICAL_ERROR", `QueryPlanStep ${this.name} does not have output stream.`);
	}

	/** Leaves {@link output} as it is now, whatever becomes of the inputs. Proton does not look at them again after some optimizations. */
	keepOutput(output = this.output): void {
		this.#known = { inputs: undefined, output };
	}

	/** Puts another step below this one. Ends what {@link keepOutput} does. */
	replaceInput(position: number, input: PlanStep): void {
		this.inputs = this.inputs.map((old, i) => (i === position ? input : old));
		this.changed();
	}

	/** Must be called after a change of anything that {@link computeOutput} looks at, except the inputs. */
	protected changed(): void {
		this.#known = undefined;
	}

	get header(): Header {
		return this.output.header;
	}

	get streaming(): boolean {
		return this.output.streaming;
	}

	/** Works out how the indexes of a table can answer the conditions of the query. Called for all steps of a plan when it is complete. */
	useFilters?(context: QueryContext): void | Promise<void>;

	/**
	 * Finds out what takes waiting, such as the parts of a table that have to be read. Called once for all steps of a plan after
	 * {@link useFilters}, before {@link build} and before all kinds of `EXPLAIN` that tell about it.
	 */
	prepare?(context: QueryContext): void | Promise<void>;

	/** Makes the operators of this step, given those of its inputs. */
	abstract build(inputs: readonly Operator[], context: QueryContext): Operator;

	/** Lines of `EXPLAIN actions = 1`. */
	describeActions(): ExplainLines {
		return [];
	}

	/** Lines of `EXPLAIN indexes = 1`. */
	describeIndexes(): ExplainLines {
		return [];
	}

	/** The same as {@link describeActions} for `json = 1`. */
	describeActionsJson(_map: JsonMap): void {}

	describeIndexesJson(_map: JsonMap): void {}

	/**
	 * Adds the processors that Proton has for this step, for `EXPLAIN PIPELINE`. Steps without inputs start a model with
	 * {@link PipelineModel.source}.
	 */
	modelPipeline(inputs: readonly PipelineModel[], _context: QueryContext): PipelineModel {
		return inputs[0] ?? new PipelineModel(this.header).source(this.name, 1);
	}
}

/** The order in which later steps want the rows of a table. */
export interface InputOrder {
	/** Number of columns of the sorting key that the order goes by. */
	readonly prefix: number;
	readonly direction: 1 | -1;
	/** No more than this many rows are needed; 0 means all. */
	readonly limit: number;
}

/** Reads a table that can skip rows. Conditions of later steps are added when the plan is complete. */
export abstract class FilterableSource extends PlanStep {
	/** The names of the sorting key, and what computes it from the columns of the table. */
	readonly sortingKey: { readonly names: readonly string[]; readonly actions: ActionsDag } | undefined;
	#inputOrder: InputOrder | undefined;

	/** Conditions that all rows of the result meet. The steps that they come from still check them. */
	readonly filters: { readonly actions: ActionsDag; readonly column: string }[] = [];
	/** The plan was not optimized: {@link filters} are only there for the primary key, which goes by the text of the query. */
	filtersAreForKey = false;

	/** The condition by which the table leaves out rows itself: the one of PREWHERE. */
	get ownFilter(): { readonly actions: ActionsDag; readonly column: string } | undefined {
		return undefined;
	}

	addFilter(actions: ActionsDag, column: string): void {
		this.filters.push({ actions, column });
	}

	/** Set if all rows have to come in the order of the sorting key, as one sequence and not part by part. */
	get inputOrder(): InputOrder | undefined {
		return this.#inputOrder;
	}

	/** Asks for rows in the order of the sorting key, or against it. With a direction of 0 either will do. */
	readInOrder(prefix: number, direction: 1 | -1 | 0, limit: number): void {
		this.#inputOrder = { prefix, direction: direction || (this.#inputOrder?.direction ?? 1), limit };
		this.changed();
	}

	/** The order of the rows for {@link output}: within each chunk, or as asked for by {@link readInOrder}. */
	protected keyOrder(header: Header): PlanOutput["sorted"] {
		const present = new Set(header.map(({ name }) => name));
		const known: string[] = [];
		for (const name of this.sortingKey?.names ?? []) {
			if (!present.has(name)) break;
			known.push(name);
		}
		if (known.length === 0) return undefined;
		const { prefix, direction } = this.#inputOrder ?? { prefix: known.length, direction: 1 };
		const columns = known.slice(0, prefix).map((name) => ({ name, direction, nullsDirection: 1 as const }));
		return { columns, scope: this.#inputOrder ? "stream" : "chunk" };
	}
}

/** Builds the operators of a tree of steps. */
export function buildPlan(step: PlanStep, context: QueryContext): Operator {
	const inputs: Operator[] = [];
	try {
		for (const input of step.inputs) inputs.push(buildPlan(input, context));
		return step.build(inputs, context);
	} catch (error) {
		// Sources may hold on to files already.
		for (const input of inputs) input.close();
		throw error;
	}
}
