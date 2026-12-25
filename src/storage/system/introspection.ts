import type { Engine } from "../../interpreter/context.ts";
import { parseValue } from "../../interpreter/convert-value.ts";
import { types } from "../../types/index.ts";
import type { TableId } from "../table.ts";
import type { LogRow } from "./system-log.ts";

/** What `system.introspection_state_log` tells of a table, an alert or a task. */
export interface ObjectState {
	/** What the object is, or which part of it this is about. */
	readonly dimension: string;
	readonly name: string;
	readonly value?: number;
	readonly text?: string;
}

/** Values of the columns that all logs about objects have. The time is in milliseconds since 1970. */
export function logIdentity({ services }: Engine, { database, name, uuid }: Required<TableId>, time: number): LogRow {
	const node = BigInt(services.server?.nodeId ?? 1);
	return { database, name, uuid: parseValue(uuid!, types.uuid), node_id: node, _tp_time: BigInt(time) };
}

export function logStates(engine: Engine, id: Required<TableId>, states: Iterable<ObjectState>, time = Date.now()): void {
	const identity = logIdentity(engine, id, time);
	for (const { dimension, name, value = 0, text = "" } of states) {
		engine.addToLog?.("introspection_state_log", {
			...identity,
			dimension,
			state_name: name,
			state_value: BigInt(value),
			state_string_value: text,
		});
	}
}
