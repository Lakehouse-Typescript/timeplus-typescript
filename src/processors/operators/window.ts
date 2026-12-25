import type { Header } from "../../common/block.ts";
import type { Chunk } from "../chunk.ts";
import type { WindowDescription } from "../descriptions.ts";
import { GeneratorOperator, type Operator } from "../operator.ts";
import { WindowCalculation } from "../window/calculation.ts";
import { RunningCalculation } from "../window/running.ts";

/** About as many rows are looked at before other work may go on. */
const BUDGET = 1 << 16;

/** Adds the values of window functions to rows that are sorted by the window. */
export class WindowTransform extends GeneratorOperator {
	readonly name = "WindowTransform";
	override readonly isNamedInErrors = false;
	readonly #input: Operator;
	readonly #window: WindowDescription;
	#totals: Chunk | undefined;

	constructor(input: Operator, header: Header, window: WindowDescription) {
		super(header, [input]);
		this.#input = input;
		this.#window = window;
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const running = RunningCalculation.for(this.#input.header, this.#window);
		if (running) {
			this.heldBytes = () => running.byteSize;
			for await (const chunk of this.chunks(this.#input)) if (chunk.rows > 0) yield* running.add(chunk);
			yield* running.finish();
			return;
		}
		const calculation = new WindowCalculation(this.#input.header, this.#window);
		this.heldBytes = () => calculation.byteSize;
		for await (const chunk of this.chunks(this.#input)) {
			if (chunk.rows === 0) continue;
			calculation.add(chunk);
			while (!calculation.work(BUDGET)) await this.breathe();
			yield* calculation.take();
		}
		calculation.finish();
		while (!calculation.work(BUDGET)) await this.breathe();
		yield* calculation.take();
	}

	/** Each of these rows is taken as an input of its own. */
	#alone(chunk: Chunk | undefined): Chunk | undefined {
		if (!chunk || chunk.rows === 0) return chunk;
		const calculation = new WindowCalculation(this.#input.header, this.#window);
		calculation.add(chunk);
		calculation.finish();
		calculation.work(Number.POSITIVE_INFINITY);
		return calculation.take().next().value ?? undefined;
	}

	override totals(): Chunk | undefined {
		this.#totals ??= this.#alone(this.#input.totals());
		return this.#totals;
	}

	override extremes(): Chunk | undefined {
		return this.#alone(this.#input.extremes());
	}
}
