import type { NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { TimeZone } from "../common/time-zone.ts";
import { checkHop, checkWindow } from "../functions/dates/windows.ts";
import { intervalOf } from "../interpreter/rewrite/index.ts";
import type { Expression } from "../parser/ast.ts";
import { type IntervalUnit, isDateTime, isDateTime64 } from "../types/index.ts";

/** The time windows of `tumble`, `hop` and `session`. */

interface WindowTime {
	/** The column that says when a row happened. */
	readonly timeColumn: string;
	/** Digits after the second that times have; 0 for `datetime`. */
	readonly scale: number;
	readonly isDateTime64: boolean;
	readonly zone: TimeZone;
	/** All sizes are counted in it. */
	readonly unit: IntervalUnit;
}

export interface TumbleWindow extends WindowTime {
	readonly kind: "tumble";
	readonly size: bigint;
}

export interface HopWindow extends WindowTime {
	readonly kind: "hop";
	readonly slide: bigint;
	readonly size: bigint;
	/** Greatest common divisor of the two. Rows are gathered in pieces of this size, which several windows share. */
	readonly piece: bigint;
}

export interface SessionWindow extends WindowTime {
	readonly kind: "session";
	/** A session ends when no row has come for this long. */
	readonly timeout: bigint;
	readonly longest: bigint;
	/** The row that starts or ends a session belongs to it. */
	readonly includeStart: boolean;
	readonly includeEnd: boolean;
}

export type StreamingWindow = TumbleWindow | HopWindow | SessionWindow;

/** Arguments behind the time, as they were written, with the intervals in the same unit. */
export type WindowSizes =
	| { readonly kind: "tumble"; readonly size: Expression; readonly timeZone: Expression | undefined }
	| { readonly kind: "hop"; readonly slide: Expression; readonly size: Expression; readonly timeZone: Expression | undefined }
	| {
			readonly kind: "session";
			readonly timeout: Expression;
			readonly longest: Expression;
			readonly includeStart: boolean;
			readonly includeEnd: boolean;
	  };

function timeOf(kind: StreamingWindow["kind"], { name, type }: NameAndType, timeZone: Expression | undefined): Omit<WindowTime, "unit"> {
	if (!isDateTime(type) && !isDateTime64(type)) {
		const title = kind[0]!.toUpperCase() + kind.slice(1);
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal column ${name} argument of function ${title}. Must be datetime or datetime64`);
	}
	let zone = type.timeZone;
	if (timeZone) {
		if (timeZone.kind !== "literal" || timeZone.value.type !== "string") {
			throw new DbError("BAD_ARGUMENTS", `Only support literal timezone argument for ${kind}`);
		}
		zone = timeZone.value.value;
	}
	const scale = isDateTime64(type) ? type.scale : 0;
	return { timeColumn: name, scale, isDateTime64: isDateTime64(type), zone: TimeZone.get(zone) };
}

/** Checks the sizes of a window. `time` is the column that rows are put into windows by. */
export function makeWindow(time: NameAndType, sizes: WindowSizes): StreamingWindow {
	const common = timeOf(sizes.kind, time, "timeZone" in sizes ? sizes.timeZone : undefined);
	if (sizes.kind === "tumble") {
		const { unit, count } = intervalOf(sizes.size);
		checkWindow("tumble", unit, count, common.scale);
		return { ...common, kind: "tumble", unit, size: count };
	}
	if (sizes.kind === "hop") {
		const [slide, size] = [intervalOf(sizes.slide), intervalOf(sizes.size)];
		const piece = checkHop(slide, size, common.scale);
		return { ...common, kind: "hop", unit: slide.unit, slide: slide.count, size: size.count, piece: piece.count };
	}
	const [timeout, longest] = [intervalOf(sizes.timeout), intervalOf(sizes.longest)];
	if (timeout.unit !== longest.unit) {
		throw new DbError(
			"BAD_ARGUMENTS",
			"Illegal type of timeout interval kind and session size interval kind of function session, must be same",
		);
	}
	if (timeout.count > longest.count) {
		throw new DbError("BAD_ARGUMENTS", "Session timeout size shall be less than or equal to max session size in session function");
	}
	const { includeStart, includeEnd } = sizes;
	return { ...common, kind: "session", unit: timeout.unit, timeout: timeout.count, longest: longest.count, includeStart, includeEnd };
}
