import { type Column, ColumnConst, ColumnString, type ColumnVector, StringBuilder } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { DateTime64Type, isDateTime, isDateTime64, types } from "../../types/index.ts";
import { callFunction, register } from "../core/define.ts";
import { type Argument, constantValue, type FunctionContext, type FunctionDefinition } from "../function.ts";
import { isDay, isMoment, secondsOfTicks, ticksColumn, zoneOf } from "./moments.ts";

export const monthNames = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
] as const;

/** The first day is Monday. */
export const weekdayNames = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

/** Parts of a date, with the function that gives their number, whether it takes a mode, and names in place of the numbers from 1. */
const parts: Record<string, { name: string; hasMode?: boolean; names?: readonly string[] }> = {
	year: { name: "to_year" },
	quarter: { name: "to_quarter" },
	month: { name: "to_month", names: monthNames },
	week: { name: "to_iso_week" },
	day_of_year: { name: "to_day_of_year" },
	day: { name: "to_day_of_month" },
	weekday: { name: "to_day_of_week", hasMode: true, names: weekdayNames },
	hour: { name: "to_hour" },
	minute: { name: "to_minute" },
	second: { name: "to_second" },
};

const textOfNumbers = Array.from({ length: 2300 }, (_, number) => String(number));

/** Names or numbers of a part of dates, as text. */
function namesOfPart(part: string, args: readonly Argument[], zonePosition: number, rows: number, context: FunctionContext): Column {
	let moment = args[0]!;
	const zone = isDay(moment.type) ? undefined : zoneOf(args, zonePosition);
	const { name, hasMode, names } = parts[part]!;
	if (isDateTime64(moment.type)) {
		// Seconds are cut off towards 1970.
		const column = ticksColumn(secondsOfTicks(moment.column, moment.type.scale, true), 0);
		moment = { name: "", type: new DateTime64Type(0), column };
	}
	const call = [moment];
	if (zone && hasMode) call.push({ name: "", type: types.uint8, column: types.uint8.constant(0, rows) });
	if (zone) call.push({ name: "", type: types.string, column: new ColumnConst(ColumnString.of([zone.name]), rows) });
	const numbers = (callFunction(name, call, rows, context).column.full() as ColumnVector).data as Uint16Array;
	const result = new StringBuilder(rows);
	const texts = names ? ["", ...names] : textOfNumbers;
	for (const number of numbers) result.append(texts[number]!);
	return result.finish();
}

const dateName: FunctionDefinition = {
	name: "date_name",
	anyCase: false,
	constantArguments: [0, 2],
	returnType(args) {
		if (args.length !== 2 && args.length !== 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function date_name doesn't match: passed ${args.length}`,
			);
		}
		const wrong = (position: number, what: string): never => {
			const message = `Illegal type ${args[position]!.type.name} of ${position + 1} argument of function date_name. Must be ${what}`;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
		};
		if (args[0]!.type.id !== "string") wrong(0, "string");
		if (!isMoment(args[1]!.type)) wrong(1, "a date or a date with time");
		if (args[2] && args[2].type.id !== "string") wrong(2, "string");
		return types.string;
	},
	execute(args, _type, rows, context) {
		const part = constantValue(args[0]) as string;
		if (!isDay(args[1]!.type)) zoneOf(args, 2, 1);
		if (!Object.hasOwn(parts, part)) throw new DbError("BAD_ARGUMENTS", `Invalid date part ${part} for function date_name`);
		return namesOfPart(part, args.slice(1), 1, rows, context);
	},
	dynamicResult: types.string,
};

const monthName: FunctionDefinition = {
	name: "month_name",
	arity: 1,
	returnType([arg]) {
		const { type } = arg!;
		if (type.id === "date" || isDateTime(type) || isDateTime64(type)) return types.string;
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			"Illegal type of argument of function month_name, should be date, datetime or datetime64",
		);
	},
	execute: (args, _type, rows, context) => namesOfPart("month", args, 1, rows, context),
	dynamicResult: types.string,
};

register(dateName, monthName);
