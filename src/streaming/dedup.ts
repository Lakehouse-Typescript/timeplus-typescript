import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { ActionsDag } from "../interpreter/actions.ts";
import type { Operator } from "../processors/operator.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";

/** What `dedup(stream, key, …, timeout, limit)` says. */
export interface DedupOptions {
	/** Computes the keys. */
	readonly actions: ActionsDag;
	readonly keys: readonly string[];
	/** Keys are forgotten after this many seconds. 0 means never. */
	readonly timeout: number;
	/** No more keys than this are kept. 0 means all. */
	readonly limit: number;
}

/** Leaves out rows with keys that have been seen before. */
export class DedupStep extends TransformStep {
	readonly name = "DedupTransformStep";
	readonly #header: Header;
	readonly options: DedupOptions;

	constructor(input: PlanStep, header: Header, options: DedupOptions) {
		super(input);
		this.#header = header;
		this.options = options;
	}

	get traits() {
		return { distinct: true, sorting: true, singleStream: false, streams: true, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return this.derive(input!, this.#header);
	}

	build(_inputs: readonly Operator[]): Operator {
		throw new DbError("NOT_IMPLEMENTED", "dedup");
	}
}
