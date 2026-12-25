import { DbError } from "../common/errors.ts";
import { intervalOf } from "../interpreter/rewrite/index.ts";
import type { EmitClause, Expression, Identifier } from "../parser/ast.ts";
import type { IntervalUnit } from "../types/index.ts";
import type { StreamingWindow } from "./windows.ts";

export interface EmitInterval {
	readonly count: bigint;
	readonly unit: IntervalUnit;
}

/** When a query over a stream gives results. */
export type EmitMode =
	/** Rows go through as they come; for queries that do not aggregate. */
	| "tail"
	| "periodic"
	| "after window close"
	| "on update"
	/** Changed groups, but not more often than each interval. */
	| "on update with batch"
	| "per event"
	| "after session close";

export interface SessionEmit {
	/** Milliseconds from the first row of a session after which it is closed. */
	readonly maxSpan: number;
	/** Milliseconds without rows after which a session is closed. */
	readonly timeout: number;
	readonly timeColumn?: string | undefined;
	readonly startColumn?: string | undefined;
	readonly endColumn?: string | undefined;
	/** Rows are only taken for as long as `maxSpan` says; sessions that are closed by the timeout are left out. */
	readonly onlyMaxSpan: boolean;
}

/** `EMIT …` with its defaults filled in. */
export interface EmitParams {
	readonly mode: EmitMode;
	readonly window: StreamingWindow | undefined;
	/** For `periodic` and `on update with batch`. */
	readonly period?: EmitInterval | undefined;
	/** Windows close this much later. */
	readonly delay?: EmitInterval | undefined;
	/** Windows close if no row comes for this long. */
	readonly timeout?: EmitInterval | undefined;
	readonly session?: SessionEmit | undefined;
	/** Give results again even if nothing has changed. */
	readonly repeat: boolean;
	/** Each result is only about the rows since the last one. */
	readonly delta: boolean;
}

const defaultPeriod: EmitInterval = { count: 2n, unit: "second" };

const interval = (node: Expression): EmitInterval => {
	const { count, unit } = intervalOf(node);
	return { count, unit };
};

function milliseconds({ count, unit }: EmitInterval, name: string): number {
	const length = { millisecond: 1, second: 1000, minute: 60_000 }[unit as string];
	if (!length) throw new DbError("UNSUPPORTED", `${name} only supports millisecond, second or minute interval`);
	return Number(count) * length;
}

const nameOf = (node: Expression | undefined): string | undefined => (node as Identifier | undefined)?.parts.join(".");

function sessionOf(session: NonNullable<EmitClause["session"]>, timeout: EmitInterval | undefined): SessionEmit {
	const maxSpan = milliseconds(interval(session.maxSpan), "MAXSPAN");
	if (maxSpan === 0) throw new DbError("INCORRECT_QUERY", "MAXSPAN interval shall not be zero");
	const pause = timeout ? milliseconds(timeout, "TIMEOUT") : 0;
	if (pause < maxSpan) throw new DbError("UNSUPPORTED", "TIMEOUT interval shall be great or equal to MAXSPAN interval");
	return {
		maxSpan,
		timeout: pause,
		timeColumn: nameOf(session.timeColumn),
		startColumn: nameOf(session.startColumn),
		endColumn: nameOf(session.endColumn),
		onlyMaxSpan: session.onlyMaxSpan,
	};
}

function modeOf(emit: EmitClause, window: StreamingWindow | undefined): EmitMode | undefined {
	if (emit.afterWindowClose) {
		if (!window) {
			throw new DbError("INCORRECT_QUERY", "Watermark emit is only supported in streaming queries with streaming window function");
		}
		return "after window close";
	}
	if (emit.periodic) return "periodic";
	if (emit.onUpdate) return emit.batch ? "on update with batch" : "on update";
	if (emit.perEvent) return "per event";
	if (emit.session) return "after session close";
	return emit.timeout && window ? "after window close" : undefined;
}

/** Reads the `EMIT` clause of a query over a stream. */
export function makeEmitParams(emit: EmitClause | undefined, window: StreamingWindow | undefined, aggregates: boolean): EmitParams {
	const mode = emit && modeOf(emit, window);
	if (emit?.delay) {
		if (!window) throw new DbError("INCORRECT_QUERY", "Watermark with delay is only supported with streaming window function");
		if (window.kind === "session") throw new DbError("NOT_IMPLEMENTED", "Watermark with delay is not supported for session window");
	}
	const isPlainTimeout = emit?.timeout && !mode;
	const timeout = emit?.timeout && !isPlainTimeout ? interval(emit.timeout) : undefined;
	if (timeout && !window && mode !== "after session close") {
		throw new DbError(
			"INCORRECT_QUERY",
			"Watermark with timeout is only supported with streaming window function or emit session close in global aggregation",
		);
	}
	const delta = emit?.mode === "delta";
	if (!aggregates) {
		if (mode) throw new DbError("INCORRECT_QUERY", "Streaming tail mode doesn't support any watermark or periodic emit");
		if (delta) throw new DbError("INCORRECT_QUERY", "EMIT DELTA is not supported in streaming tail mode");
	} else if (delta && window) {
		throw new DbError("INCORRECT_QUERY", "EMIT DELTA is not supported in streaming window aggregation");
	}
	const wanted = emit?.periodic ?? emit?.batch;
	const isDefault = aggregates && !mode && !window;
	return {
		mode: mode ?? (!aggregates ? "tail" : window ? "after window close" : "periodic"),
		window,
		period: isDefault ? defaultPeriod : wanted && interval(wanted),
		delay: emit?.delay && interval(emit.delay),
		timeout,
		session: emit?.session && sessionOf(emit.session, timeout),
		repeat: emit?.repeat ?? false,
		delta,
	};
}

/** The aggregation gives nothing but the groups that have changed. */
export const onlyUpdates = ({ mode }: EmitParams): boolean => mode === "on update" || mode === "on update with batch";
