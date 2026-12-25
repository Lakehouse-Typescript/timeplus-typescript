import { DbError } from "../../common/errors.ts";
import type { EmitClause, Expression, SelectQuery, TableExpression } from "../../parser/index.ts";
import { call } from "../tree.ts";
import { collectCalls } from "./collect.ts";
import type { RewriteContext } from "./context.ts";
import { eventTimeColumn, literalOf } from "./walk.ts";
import {
	checkInterval,
	hopArguments,
	intervalCall,
	intervalOf,
	scaleOfInterval,
	tumbleArguments,
	unitTitle,
	withUnitOf,
} from "./windows.ts";

/** The `EMIT` clause: its checks, and `LAST`, which is turned into other parts of the query. */

const intervals = [
	["periodic", "PERIODIC"],
	["batch", "BATCH"],
	["delay", "DELAY"],
	["last", "LAST"],
	["timeout", "TIMEOUT"],
] as const satisfies readonly (readonly [keyof EmitClause, string])[];

/** Throws if an interval of `EMIT` is not one. */
export function checkEmit({ emit }: SelectQuery): void {
	for (const [key, name] of intervals) if (emit?.[key]) checkInterval(emit[key], `Invalid ${name} interval in EMIT clause`);
}

/** Turns `EMIT … LAST 1h` into a condition on the event time, and with aggregate functions into a hopping window. */
export function applyEmitLast(select: SelectQuery, context: RewriteContext): void {
	const last = select.emit?.last;
	if (!last) return;
	if (applyToWindow(select, last)) return;
	if (applyToAggregates(select, last, context)) return;
	if (!select.emit!.onProcessingTime) addTimeCondition(select, last);
	delete select.emit!.last;
}

/** `_tp_time >= now64(3, 'UTC') - last`: from there the stream is read, and older rows are left out. */
function addTimeCondition(select: SelectQuery, last: Expression): void {
	const now = call("now64", literalOf(3), literalOf("UTC"));
	const condition = call("greater_or_equals", { kind: "identifier", parts: [eventTimeColumn] }, call("minus", now, last));
	select.where = select.where ? call("and", select.where, condition) : condition;
}

function tablesOf(select: SelectQuery): TableExpression[] {
	return (select.from ?? []).flatMap((element) => (element.kind === "table" ? [element.table] : []));
}

function applyToWindow(select: SelectQuery, last: Expression): boolean {
	const window = tablesOf(select)[0]?.func;
	const name = window?.name.toLowerCase();
	if (!window || (name !== "tumble" && name !== "hop")) return false;
	// For `hop` this is the step.
	const interval = name === "tumble" ? tumbleArguments(window).size : hopArguments(window).step;
	if (!select.emit!.onProcessingTime) addTimeCondition(select, last);
	const windowInterval = intervalOf(interval);
	const lastInterval = intervalOf(last);
	if (windowInterval.inMonths !== lastInterval.inMonths) {
		throw new DbError(
			"SYNTAX_ERROR",
			`Cannot convert between win interval '${unitTitle(windowInterval.unit)}' and last interval '${unitTitle(lastInterval.unit)}'`,
		);
	}
	delete select.emit!.last;
	return true;
}

function applyToAggregates(select: SelectQuery, last: Expression, context: RewriteContext): boolean {
	const [table, ...others] = tablesOf(select);
	if (others.length) throw new DbError("SYNTAX_ERROR", "No support several tables in the `emit last` policy");
	if (!table || (!select.groupBy && !collectCalls(select, context, true).length)) return false;

	const emit = select.emit!;
	const periodic = emit.periodic ?? intervalCall(2n, "second");
	const step = intervalOf(periodic);
	const length = intervalOf(last);
	if (step.inMonths !== length.inMonths) {
		throw new DbError(
			"SYNTAX_ERROR",
			`Cannot convert between periodic interval '${unitTitle(step.unit)}' and last interval '${unitTitle(length.unit)}'`,
		);
	}
	const windows = (length.length + step.length - 1n) / step.length;
	const maxWindows = context.settings.number("max_windows");
	if (windows === 0n || windows > maxWindows) {
		throw new DbError(
			"SYNTAX_ERROR",
			`Too big range or too small emit interval. Make sure 'range / emit_interval' is less or equal to ${maxWindows}`,
		);
	}
	const lengthCall = withUnitOf(last, length, step);

	let time: Expression = { kind: "identifier", parts: [eventTimeColumn] };
	if (emit.onProcessingTime) {
		const scale = scaleOfInterval(step);
		time = scale ? call("now64", literalOf(scale), literalOf("UTC")) : call("now", literalOf("UTC"));
	}
	const source: Expression = table.func ?? table.subquery ?? { ...table.table!, isTable: true };
	if (table.alias) source.alias = table.alias;
	select.from = [
		{ kind: "table", table: { kind: "table_expression", func: call("hop", source, time, withUnitOf(periodic, step, length), lengthCall) } },
	];
	addTimeCondition(select, lengthCall);
	select.groupBy = [...(select.groupBy ?? []), { kind: "identifier", parts: ["window_end"] }];
	delete emit.periodic;
	delete emit.last;
	return true;
}
