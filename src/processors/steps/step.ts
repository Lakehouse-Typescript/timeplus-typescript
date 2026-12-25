import type { Header } from "../../common/block.ts";
import { type PlanOutput, PlanStep } from "../plan.ts";

/** What a step with one input leaves as it was. */
export interface StepTraits {
	readonly distinct: boolean;
	readonly sorting: boolean;
	/** The step itself runs in one stream, whatever its input does. */
	readonly singleStream: boolean;
	/** There are as many streams as before. */
	readonly streams: boolean;
	readonly shuffling?: boolean;
	/** As many rows come out as go in. */
	readonly rows: boolean;
}

/** A step with one input. */
export abstract class TransformStep extends PlanStep {
	constructor(input: PlanStep) {
		super([input]);
	}

	get input(): PlanStep {
		return this.inputs[0]!;
	}

	set input(input: PlanStep) {
		this.replaceInput(0, input);
	}

	abstract get traits(): StepTraits;

	/** What is known about the output, going by the traits. */
	protected derive(input: PlanOutput, header: Header, traits: StepTraits = this.traits): PlanOutput {
		let distinct = traits.distinct ? input.distinct : undefined;
		if (distinct && !distinct.every((name) => header.some((column) => column.name === name))) distinct = undefined;
		return {
			header,
			streaming: input.streaming,
			distinct,
			singleStream: traits.singleStream || (input.singleStream && traits.streams),
			sorted: traits.sorting ? input.sorted : undefined,
			shuffledBy: traits.shuffling ? input.shuffledBy : undefined,
		};
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return this.derive(input!, input!.header);
	}
}

/** Lines `label: first`, and the rest below the first one. */
export function describeList(label: string, items: readonly string[]): string[] {
	const space = " ".repeat(label.length);
	return items.map((item, i) => (i === 0 ? label : space) + item);
}
