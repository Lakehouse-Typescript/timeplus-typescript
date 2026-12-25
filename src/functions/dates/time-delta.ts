import { ColumnVector, StringBuilder } from "../../columns/index.ts";
import { type ByteString, encodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { float64Text } from "../../serialization/write-text.ts";
import { isStringOrFixedString, types } from "../../types/index.ts";
import { convertNumbers } from "../core/convert-numbers.ts";
import { dataOf, register } from "../core/define.ts";
import { constantValue, type FunctionDefinition } from "../function.ts";

const minute = 60;
const hour = 60 * minute;
const day = 24 * hour;
/** Months and years are only roughly right. */
const month = 30.5 * day;
const year = 365 * day;

const unitNames: readonly [seconds: number, names: string][] = [
	[year, "years year yr y"],
	[month, "months month mo"],
	[7 * day, "weeks week w"],
	[day, "days day d"],
	[hour, "hours hour hr h"],
	[minute, "minutes minute min m"],
	[1, "seconds second sec s"],
	[1e-3, "milliseconds millisecond millisec ms"],
	[1e-6, "microseconds microsecond microsec μs us"],
	[1e-9, "nanoseconds nanosecond nanosec ns"],
];
const secondsOfUnit = new Map(
	unitNames.flatMap(([seconds, names]) => names.split(" ").map((name) => [encodeUtf8(name), seconds] as const)),
);

/** Digits after which a number is cut off. */
const longestNumber = 127;

const wrongCount = (name: string, count: number, should: string) =>
	new DbError(
		"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
		`Number of arguments for function ${name} doesn't match: passed ${count}, should be ${should}`,
	);

/** Seconds in a text like `1yr-2mo, 3 hours`: numbers with units, and at most one of `;-+,:` between them. */
function parseDelta(text: ByteString): number {
	const fail = (what: string) => new DbError("BAD_ARGUMENTS", `Invalid expression for function parse_time_delta, ${what}`);
	const body = text.replace(/[ .]+$/, "");
	if (body === "") throw fail(`don't find valid characters, str: "${text}"`);
	if (!/[a-zA-Z]$/.test(body)) throw fail(`str: "${text}"`);
	const part = / *(?:(\d+)(\.\d*)?)? *([^\d;+,: -]*) *[;+,: -]? */y;
	let result = 0;
	while (part.lastIndex < body.length) {
		const [, whole, fraction = "", unit = ""] = part.exec(body)!;
		if (whole === undefined) throw fail(`find number failed, str: "${text}"`);
		if (fraction === ".") throw fail(`find number after '.' failed, str: "${text}"`);
		if (unit === "") throw fail(`find unit failed, str: "${text}"`);
		const seconds = secondsOfUnit.get(unit);
		if (seconds === undefined) throw fail(`parse unit failed: "${unit}"`);
		result += Number((whole + fraction).slice(0, longestNumber)) * seconds;
	}
	return result;
}

const parseTimeDelta: FunctionDefinition = {
	name: "parse_time_delta",
	dynamicResult: types.float64,
	returnType(args) {
		if (args.length !== 1) throw wrongCount("parse_time_delta", args.length, "1");
		const { type } = args[0]!;
		if (type.id !== "string") throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Cannot format ${type.name} as time string`);
		return types.float64;
	},
	execute([text], _type, rows) {
		const column = text!.column.full();
		return new ColumnVector(
			"f64",
			Float64Array.from({ length: rows }, (_, row) => parseDelta(column.get(row) as ByteString)),
		);
	},
};

const units: readonly [name: string, seconds: number][] = [
	["year", year],
	["month", month],
	["day", day],
	["hour", hour],
	["minute", minute],
	["second", 1],
];

/** Text like `1 year, 2 months and 3 seconds`, with units from the one at `largest` on. */
function deltaText(seconds: number, largest: number): string {
	if (!Number.isFinite(seconds)) return float64Text(seconds);
	let rest = Math.abs(seconds);
	let text = "";
	for (const [name, size] of units.slice(largest)) {
		if (rest + 1 === rest) {
			// Smaller units would only show how floats are rounded.
			return `${seconds < 0 ? "-" : ""}${text}${float64Text(Math.floor(rest / size))} ${name}s`;
		}
		const count = Math.trunc(rest / size);
		if (count === 0 && (size > 1 || text)) continue;
		rest -= count * size;
		text += `${text && (rest < 1 ? " and " : ", ")}${count} ${name}${count === 1 ? "" : "s"}`;
	}
	return (seconds < 0 ? "-" : "") + text;
}

const isSmallNumber = /^(u?int(8|16|32|64)|float(32|64)|bool)$/;

const formatReadableTimeDelta: FunctionDefinition = {
	name: "format_readable_time_delta",
	constantArguments: [1],
	dynamicResult: types.string,
	returnType(args) {
		const name = "format_readable_time_delta";
		if (args.length < 1) throw wrongCount(name, args.length, "at least 1");
		if (args.length > 2) throw wrongCount(name, args.length, "at most 2");
		const [delta, unit] = args;
		if (!isSmallNumber.test(delta!.type.id)) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Cannot format ${delta!.type.name} as time delta`);
		}
		if (unit && !isStringOrFixedString(unit.type)) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${unit.type.name} of argument maximum_unit of function ${name}`);
		}
		return types.string;
	},
	execute([delta, unit], _type, rows) {
		const largestName = ((unit && constantValue(unit)) as string) || "years";
		const largest = units.findIndex(([name]) => `${name}s` === largestName);
		if (largest < 0) {
			throw new DbError(
				"BAD_ARGUMENTS",
				`Unexpected value of maximum unit argument (${largestName}) for function format_readable_time_delta, the only allowed values are:` +
					" 'seconds', 'minutes', 'hours', 'days', 'months', 'years'",
			);
		}
		const { isConst } = delta!.column;
		const seconds = (convertNumbers(dataOf(delta!.column), "f64", isConst ? 1 : rows) as ColumnVector).data as Float64Array;
		const texts = new StringBuilder(rows, rows * 32);
		for (let row = 0; row < rows; row++) texts.append(deltaText(seconds[isConst ? 0 : row]!, largest));
		return texts.finish();
	},
};

register(parseTimeDelta, formatReadableTimeDelta);
