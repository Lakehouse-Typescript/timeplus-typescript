import type { Column } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import type { FunctionMemory } from "../functions/function.ts";
import { parseType } from "../types/factory.ts";
import type { DataType } from "../types/index.ts";
import { loadColumn, saveColumn } from "./state-columns.ts";

/** What stateful functions remember, in checkpoints. */

const NUMBER = 0;
const BIG_INTEGER = 1;
const COLUMN = 2;

/**
 * The shards of a stream have an expression each, but share what its functions remember. All of them save it, some while others still
 * have rows to come, so the one that was saved last is the right one.
 */
let saves = 0;
const loaded = new WeakMap<FunctionMemory, number>();

/** Writes the memories of the stateful functions of an expression. */
export function saveMemories(output: ByteWriter, memories: readonly FunctionMemory[]): void {
	output.varUInt(++saves);
	output.varUInt(memories.length);
	for (const memory of memories) {
		output.varUInt(memory.size);
		for (const [name, value] of memory) {
			output.string(name);
			if (typeof value === "object") {
				output.varUInt(COLUMN);
				output.string(value.type.name);
				output.varUInt(value.column.size);
				saveColumn(output, value.type, value.column);
			} else {
				output.varUInt(typeof value === "number" ? NUMBER : BIG_INTEGER);
				output.string(String(value));
			}
		}
	}
}

/** Reads what {@link saveMemories} has written into memories of the same functions. */
export function loadMemories(input: ByteReader, memories: readonly FunctionMemory[]): void {
	const order = input.varUInt();
	const count = input.varUInt();
	if (count !== memories.length) {
		fail(
			"RECOVER_CHECKPOINT_FAILED",
			"Failed to recover expression actions checkpoint. Number of stateful functions are not the same, " +
				`checkpointed=${count}, current=${memories.length}`,
		);
	}
	for (const memory of memories) {
		const isLast = order > (loaded.get(memory) ?? 0);
		if (isLast) {
			loaded.set(memory, order);
			memory.clear();
		}
		for (let left = input.varUInt(); left > 0; left--) {
			const name = input.string();
			const kind = input.varUInt();
			const text = input.string();
			let value: number | bigint | { type: DataType; column: Column };
			if (kind === COLUMN) {
				const type = parseType(text);
				value = { type, column: loadColumn(input, type, input.varUInt()) };
			} else value = kind === NUMBER ? Number(text) : BigInt(text);
			if (isLast) memory.set(name, value);
		}
	}
}
