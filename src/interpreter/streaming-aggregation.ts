import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { AggregationParams } from "../processors/aggregation-params.ts";
import type { SessionKeyParams, StreamingAggregationParams, StreamingGrouping } from "../streaming/aggregation.ts";
import { type EmitParams, onlyUpdates } from "../streaming/emit-params.ts";
import { windowEnd, windowStart } from "../streaming/names.ts";
import { DateTime64Type } from "../types/index.ts";
import { deltaColumn, eventTimeColumn } from "./rewrite/walk.ts";
import type { StreamingSelect } from "./select.ts";

export interface StreamingAggregation {
	readonly params: AggregationParams;
	readonly keys: readonly NameAndType[];
	/** Columns that go into the aggregation. */
	readonly input: Header;
	readonly streaming: StreamingSelect;
	readonly emit: EmitParams;
	readonly settings: Settings;
}

const timeTypes = new Set(["date", "date32", "datetime", "datetime64"]);

const notImplemented = (message: string): never => {
	throw new DbError("NOT_IMPLEMENTED", message);
};

/** Says how a `GROUP BY` over a stream is computed: by which windows, with which `EMIT`, and what is remembered of the groups. */
export function streamingAggregationParams({
	params,
	keys,
	input,
	streaming,
	emit,
	settings,
}: StreamingAggregation): StreamingAggregationParams {
	const { semantics, window, emitVersion, ownEmit } = streaming;
	const delta = semantics.input.changelog ? input.findIndex(({ name }) => name === deltaColumn) : -1;
	let grouping: StreamingGrouping = "other";
	const windowKeys: string[] = [];
	const otherKeys: string[] = [];
	for (const { name, type } of keys) {
		// Without a window these are names like any others.
		if (window && (name === windowStart || name === windowEnd) && timeTypes.has(type.id)) {
			windowKeys.unshift(name);
			grouping = name === windowEnd ? "window end" : "window start";
		} else otherKeys.push(name);
	}
	if (ownEmit) {
		const start = "User defined aggregation function with emit strategy shouldn't be used together with";
		if (params.aggregates.length > 1) notImplemented(`${start} other aggregation function`);
		if (window) notImplemented(`${start} streaming window`);
		grouping = "user defined";
	}
	if (params.overflowMode !== "throw") {
		notImplemented(`Streaming aggregation group by overflow mode '${params.overflowMode.toUpperCase()}' is not implemented`);
	}
	const emitChangelog = semantics.output.changelog;
	const hybrid = settings.string("default_hash_table") === "hybrid";
	if (emit.mode === "after session close" && !hybrid) {
		notImplemented(
			"`EMIT AFTER SESSION CLOSE` aggregation only supports hybrid hash table, use `SETTINGS default_hash_table='hybrid' for the query",
		);
	}
	return {
		...params,
		keys: [...windowKeys, ...otherKeys],
		emit,
		grouping,
		windowKeys: windowKeys.length,
		delta: delta < 0 ? undefined : delta,
		tracking: emitChangelog ? "retractions" : onlyUpdates(emit) ? "updates" : "none",
		emitVersion,
		emitChangelog,
		keepWindows: settings.number("keep_windows"),
		onlyRealUpdates: settings.bool("optimize_aggregation_emit_on_updates"),
		historyIsUnique: settings.bool("aggregation_backfill_key_unique"),
		stateTtl: settings.number("aggregate_state_ttl_sec"),
		hybrid,
		sessionKey: emit.session && sessionKeyOf(emit.session, input, settings),
	};
}

/** `EMIT AFTER SESSION CLOSE`: finds its columns, and says the longest time of a session in ticks of the time column. */
function sessionKeyOf(session: NonNullable<EmitParams["session"]>, input: Header, settings: Settings): SessionKeyParams {
	const { timeColumn, startColumn, endColumn, maxSpan, timeout, onlyMaxSpan } = session;
	const time = input.findIndex(({ name }) => name === (timeColumn ?? eventTimeColumn));
	if (time < 0) {
		throw new DbError(
			"LOGICAL_ERROR",
			timeColumn
				? `Session timestamp column='${timeColumn}' is missing which is required by \`EMIT AFTER SESSION CLOSE IDENTIFIED BY\``
				: `'${eventTimeColumn}' column is missing which is required by \`EMIT AFTER SESSION CLOSE\` clause when \`IDENTIFIED BY ts_col\` is not present`,
		);
	}
	const flagOf = (name: string | undefined, title: "start" | "end"): number | undefined => {
		if (!name) return undefined;
		const position = input.findIndex((column) => column.name === name);
		if (position < 0) {
			throw new DbError(
				"UNKNOWN_IDENTIFIER",
				`Session ${title} column='${name}' is missing which is required by \`EMIT AFTER SESSION CLOSE IDENTIFIED BY\``,
			);
		}
		const { type } = input[position]!;
		if (type.id !== "bool" && type.id !== "uint8") {
			throw new DbError("UNSUPPORTED", `Session ${title} column only supports Bool or UInt8 column types, but got '${type.id}'`);
		}
		return position;
	};
	return {
		time,
		start: flagOf(startColumn, "start"),
		end: flagOf(endColumn, "end"),
		maxSpan: ticksOf(maxSpan, input[time]!),
		timeout,
		onlyMaxSpan,
		mergeOpenSessions: settings.bool("merge_open_sessions"),
		includeEnd: settings.bool("include_session_end"),
	};
}

function ticksOf(milliseconds: number, { type }: NameAndType): bigint {
	if (type instanceof DateTime64Type) {
		const scale = 10 ** type.scale;
		// Proton cuts the milliseconds off for times without them.
		return scale < 1000 ? BigInt(Math.floor(milliseconds / 1000)) * BigInt(scale) : BigInt(milliseconds) * BigInt(scale / 1000);
	}
	if (type.id !== "datetime") {
		throw new DbError("UNSUPPORTED", `\`IDENTIFIED BY ts_col\` only supports DateTime or DateTime64 types, but got '${type.id}'`);
	}
	if (milliseconds % 1000 !== 0) {
		throw new DbError(
			"SYNTAX_ERROR",
			"`IDENTIFIED BY ts_col` is datetime which has seconds precision but the `MAXSPAN` is not full in seconds. " +
				"Pick a MAXSPAN which is full in seconds. For example, `2s`",
		);
	}
	return BigInt(milliseconds / 1000);
}
