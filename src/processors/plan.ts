import type { Header } from "../common/block.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { SortDescription } from "./descriptions.ts";
import type { Operator } from "./operator.ts";

/** What is known about the rows that a step gives. */
export interface PlanOutput {
	readonly header: Header;
	/** The rows never end. */
	readonly streaming: boolean;
	/** Order of the rows, if there is one. */
	readonly sorted?: { readonly columns: SortDescription; readonly scope: "chunk" | "stream" | "global" } | undefined;
	/** No two rows have the same values in these columns. */
	readonly distinct?: readonly string[] | undefined;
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

	constructor(inputs: PlanStep[] = []) {
		this.inputs = inputs;
	}

	/** Worked out from the inputs as they are now, since optimizations change the tree. */
	abstract get output(): PlanOutput;

	get header(): Header {
		return this.output.header;
	}

	get streaming(): boolean {
		return this.output.streaming;
	}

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
}

/** Builds the operators of a tree of steps. */
export function buildPlan(step: PlanStep, context: QueryContext): Operator {
	return step.build(
		step.inputs.map((input) => buildPlan(input, context)),
		context,
	);
}
