import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { Operator } from "../processors/operator.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";

export interface ChangelogConvertOptions {
	/** Columns that make a row unique. */
	readonly keys: readonly string[];
	/** Rows with a smaller value here than the last one with the same keys are left out. */
	readonly version?: string | undefined;
	/** Of rows with the same version the later one wins. */
	readonly lateInsertOverrides: boolean;
	/** Old rows, those from before the end of the history, have no key twice. */
	readonly historyIsUnique: boolean;
}

/** Makes a changelog of rows: a row with a key that was there before takes the old row back with `_tp_delta = -1`. */
export class ChangelogConvertStep extends TransformStep {
	readonly name = "ChangelogConvertStep";
	readonly #header: Header;
	readonly options: ChangelogConvertOptions;

	constructor(input: PlanStep, header: Header, options: ChangelogConvertOptions) {
		super(input);
		this.#header = header;
		this.options = options;
	}

	get traits() {
		return { distinct: true, sorting: false, singleStream: false, streams: true, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return this.derive(input!, this.#header);
	}

	build(_inputs: readonly Operator[]): Operator {
		throw new DbError("NOT_IMPLEMENTED", "changelog");
	}
}
