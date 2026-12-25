import type { CreateTaskQuery, Interval } from "../parser/ast.ts";
import { formatNode } from "../parser/index.ts";
import type { Stored } from "../storage/definition-store.ts";
import type { TableId } from "../storage/table.ts";

/** What `CREATE TASK` says about a task, apart from its name. */
export interface TaskDefinition extends Pick<CreateTaskQuery, "schedule" | "timeout" | "checkpoint" | "checkpointNames" | "sql"> {
	/** The table that gets the rows. */
	readonly into?: Pick<TableId, "database" | "name">;
	readonly isPaused?: boolean;
}

export type Task = Stored<TaskDefinition>;

const secondsOf: Readonly<Record<string, number>> = {
	nanosecond: 1e-9,
	microsecond: 1e-6,
	millisecond: 1e-3,
	second: 1,
	minute: 60,
	hour: 3600,
	day: 86_400,
};

/** Milliseconds in an interval of an alert or a task. */
export function millisecondsOf({ value, unit }: Interval): number {
	return Math.trunc(value * secondsOf[unit]! * 1000);
}

const LEAST_TIMEOUT = 10_000;

/** Milliseconds that a run may take. */
export function timeoutOf({ timeout }: TaskDefinition): number {
	return Math.max(millisecondsOf(timeout), LEAST_TIMEOUT);
}

/** When a task has to run next, in milliseconds since 1970: at whole multiples of its interval. */
export function nextRun({ schedule }: TaskDefinition, now: number): number {
	const interval = Math.max(1000, Math.trunc(millisecondsOf(schedule) / 1000) * 1000);
	return (Math.floor(now / interval) + 1) * interval;
}

/** The statement that makes a task. */
export function taskStatement({ database, name }: Pick<Task, "database" | "name">, { into, isPaused, ...rest }: TaskDefinition): string {
	const target = into && { into: { database: into.database, table: into.name } };
	return formatNode({ kind: "create_task", database, name, ...rest, ...target });
}
