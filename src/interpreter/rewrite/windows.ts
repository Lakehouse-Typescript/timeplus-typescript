import type { ErrorCodeName } from "../../common/error-codes.ts";
import { DbError } from "../../common/errors.ts";
import { type Expression, type FunctionCall, formatNode, type IntervalUnit, type SessionRange } from "../../parser/index.ts";
import { call } from "../tree.ts";
import { literalOf } from "./walk.ts";

/** Intervals in queries, and the arguments of `tumble`, `hop` and `session`. */

const units: readonly IntervalUnit[] = [
	"nanosecond",
	"microsecond",
	"millisecond",
	"second",
	"minute",
	"hour",
	"day",
	"week",
	"month",
	"quarter",
	"year",
];

/** Nanoseconds, and months from `month` on. */
const unitSizes: Readonly<Record<IntervalUnit, bigint>> = {
	nanosecond: 1n,
	microsecond: 1000n,
	millisecond: 1_000_000n,
	second: 1_000_000_000n,
	minute: 60_000_000_000n,
	hour: 3_600_000_000_000n,
	day: 86_400_000_000_000n,
	week: 604_800_000_000_000n,
	month: 1n,
	quarter: 3n,
	year: 12n,
};

/** The unit of a call such as `to_interval_second(5)`. */
export function intervalUnitOf(node: Expression | undefined): IntervalUnit | undefined {
	if (node?.kind !== "function" || !node.name.startsWith("to_interval_")) return undefined;
	const unit = node.name.slice("to_interval_".length) as IntervalUnit;
	return units.includes(unit) ? unit : undefined;
}

/** Throws unless the node is an interval of days or less. `text` tells where it stands. */
export function checkInterval(node: Expression, text: string): void {
	const unit = intervalUnitOf(node);
	if (!unit) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", text);
	if (units.indexOf(unit) > units.indexOf("day")) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${text}: the max interval kind supported is DAY.`);
	}
}

/** An interval with its length in the smallest unit that it can be compared in: nanoseconds or months. */
export interface WindowInterval {
	readonly count: bigint;
	readonly unit: IntervalUnit;
	readonly length: bigint;
	readonly inMonths: boolean;
}

function makeInterval(count: bigint, unit: IntervalUnit): WindowInterval {
	return { count, unit, length: count * unitSizes[unit], inMonths: units.indexOf(unit) >= units.indexOf("month") };
}

/** The value of an interval. It must be a constant above zero. */
export function intervalOf(node: Expression): WindowInterval {
	const unit = intervalUnitOf(node);
	if (!unit) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Invalid interval function");
	const [argument] = (node as FunctionCall).args;
	if (argument?.kind !== "literal") throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Invalid interval argument");
	const { value } = argument;
	let count: bigint;
	if (value.type === "uint64" || value.type === "int64") count = value.value;
	else if (value.type === "string") count = BigInt(Number.parseInt(value.value, 10) || 0);
	else throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Invalid interval argument");
	if (count <= 0n) {
		throw new DbError("BAD_ARGUMENTS", `Invalid interval value '${formatNode(node)}', it must be a positive integer`);
	}
	return makeInterval(count, unit);
}

export function intervalCall(count: bigint, unit: IntervalUnit): FunctionCall {
	return call(`to_interval_${unit}`, literalOf(count));
}

/** An interval in the unit of another one if that is smaller. The result is at least 1. */
export function withUnitOf(node: Expression, { length, unit }: WindowInterval, other: WindowInterval): Expression {
	if (units.indexOf(unit) <= units.indexOf(other.unit)) return node;
	const size = unitSizes[other.unit];
	return intervalCall(length < size ? 1n : length / size, other.unit);
}

/** How many digits of a second an interval needs. */
export function scaleOfInterval({ length, inMonths }: WindowInterval): number {
	if (inMonths) return 0;
	let scale = 9;
	for (let factor = 10n; scale > 0 && length % factor === 0n; factor *= 10n) scale--;
	return scale;
}

/** The name with a big letter, as in messages. */
export function unitTitle(unit: IntervalUnit): string {
	return unit[0]!.toUpperCase() + unit.slice(1);
}

const tumbleHelp =
	"Function 'tumble' requires from 2 to 4 parameters: <name of the table>, [timestamp column], <tumble window size>, [time zone]";
const hopHelp =
	"Function 'hop' requires from 3 to 5 parameters: <name of the table>, [timestamp column], <hop interval size>, <hop window size>, [time zone]";
const sessionHelp =
	"Function 'session' requires at least 2 parameters: <name of the stream>, [timestamp column], <timeout interval>, [max session time], " +
	"[session range comparision] | [start_prediction, end_prediction]";

const isInterval = (node: Expression | undefined): boolean => intervalUnitOf(node) !== undefined;
const isTime = (node: Expression | undefined): boolean => node?.kind === "identifier" || (node?.kind === "function" && !isInterval(node));

function checkCount(args: readonly Expression[], least: number, most: number, help: string): void {
	const code: ErrorCodeName | undefined =
		args.length < least ? "TOO_FEW_ARGUMENTS_FOR_FUNCTION" : args.length > most ? "TOO_MANY_ARGUMENTS_FOR_FUNCTION" : undefined;
	if (code) throw new DbError(code, help);
}

/** Takes the time, a number of intervals and the time zone. Nothing may be left over. */
function takeArguments(args: readonly Expression[], intervals: number, help: string) {
	const rest = args.slice(1);
	const time = isTime(rest[0]) ? rest.shift() : undefined;
	const found = rest.splice(0, intervals);
	const timeZone = rest[0]?.kind === "literal" ? rest.shift() : undefined;
	if (rest.length || found.length !== intervals || !found.every(isInterval)) throw new DbError("BAD_ARGUMENTS", help);
	return { table: args[0]!, time, intervals: found, timeZone };
}

/** `tumble(table, [time], size, [time zone])` */
export function tumbleArguments({ args }: FunctionCall) {
	checkCount(args, 2, 4, tumbleHelp);
	const { intervals, ...rest } = takeArguments(args, 1, tumbleHelp);
	return { ...rest, size: intervals[0]! };
}

/** `hop(table, [time], step, size, [time zone])` */
export function hopArguments({ args }: FunctionCall) {
	checkCount(args, 3, 5, hopHelp);
	const { intervals, ...rest } = takeArguments(args, 2, hopHelp);
	return { ...rest, step: intervals[0]!, size: intervals[1]! };
}

export interface SessionArguments {
	readonly table: Expression;
	readonly time?: Expression | undefined;
	readonly timeout: Expression;
	readonly maxSize?: Expression | undefined;
	/** Conditions for the first and the last row of a session. */
	readonly range?: Omit<SessionRange, "kind" | "alias" | "preferAlias"> | undefined;
}

/** `session(table, [time], timeout, [longest session], [start, end])` */
export function sessionArguments({ args }: FunctionCall): SessionArguments {
	checkCount(args, 2, 6, sessionHelp);
	const rest = args.slice(1);
	const time = isTime(rest[0]) ? rest.shift() : undefined;
	if (!isInterval(rest[0])) throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", sessionHelp);
	const timeout = rest.shift()!;
	const maxSize = isInterval(rest[0]) ? rest.shift() : undefined;
	let range: SessionArguments["range"];
	if (rest[0]?.kind === "session_range") {
		const { start, end, includeStart, includeEnd } = rest.shift() as SessionRange;
		range = { start, end, includeStart, includeEnd };
	} else if (rest[0]?.kind === "function") {
		const [start, end] = rest.splice(0, 2);
		if (end?.kind !== "function") {
			throw new DbError(
				"MISSING_SESSION_KEY",
				"session window requires both start and end predictions or none, but only start or end prediction is specified",
			);
		}
		range = { start: start!, end, includeStart: true, includeEnd: true };
	}
	if (rest.length) throw new DbError("BAD_ARGUMENTS", sessionHelp);
	return { table: args[0]!, time, timeout, maxSize, range };
}
