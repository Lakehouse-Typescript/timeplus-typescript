import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { FunctionMemory } from "../functions/function.ts";
import { type ActionsDag, CompiledActions } from "../interpreter/actions.ts";
import type { Chunk } from "../processors/chunk.ts";
import type { Operator } from "../processors/operator.ts";
import { StatefulTransform } from "../processors/stateful-transform.ts";
import { loadMemories, saveMemories } from "./function-memory.ts";

/** Computes columns behind `PARTITION BY`: stateful functions remember something else for each group. */
export class ExpressionTransformWithSubstream extends StatefulTransform {
	readonly name = "ExpressionTransformWithSubstream";
	readonly #actions: CompiledActions;
	readonly #functions: number;
	readonly #memories = new Map<string, readonly FunctionMemory[]>();

	constructor(input: Operator, actions: ActionsDag) {
		const compiled = new CompiledActions(actions, input.header);
		super(compiled.header, input);
		this.#actions = compiled;
		this.#functions = compiled.memories.length;
	}

	override get hasState(): boolean {
		return this.#functions > 0;
	}

	protected compute(chunk: Chunk): Chunk {
		if (this.hasState && chunk.rows > 0) this.#actions.memories = this.#memoriesOf(chunk.context?.substream ?? "");
		const { columns, rows } = this.#actions.run(chunk.columns, chunk.rows);
		return chunk.with(columns, rows);
	}

	#memoriesOf(substream: string): readonly FunctionMemory[] {
		let memories = this.#memories.get(substream);
		if (!memories) {
			memories = Array.from({ length: this.#functions }, () => new Map());
			this.#memories.set(substream, memories);
		}
		return memories;
	}

	protected save(output: ByteWriter): void {
		output.varUInt(this.#memories.size);
		for (const [substream, memories] of this.#memories) {
			output.string(substream);
			saveMemories(output, memories);
		}
	}

	protected load(input: ByteReader): void {
		for (let left = input.varUInt(); left > 0; left--) loadMemories(input, this.#memoriesOf(input.string()));
	}
}
