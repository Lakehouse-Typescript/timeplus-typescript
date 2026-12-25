import { ColumnVector } from "../../columns/index.ts";
import { SplitTicks, ticksPerSecond } from "../../common/date-text.ts";
import { dayOfMonthOf, dayOfWeek, epochIndex, monthOf, quarterOf, secondsPerDay, yearOf } from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import type { TimeZone } from "../../common/time-zone.ts";
import { type DataType, type IntervalUnit, isDateTime64, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type Argument, constantValue, type FunctionDefinition } from "../function.ts";
import { dayStarts, relativeHour, relativeWeek, secondsOfMoment } from "./extract.ts";
import { clocksOf, dayIndexesOf, isDay, isMoment, isUnsigned, putTicks, typeZone, zoneOf } from "./moments.ts";

const unitNames: Record<string, IntervalUnit> = {};
for (const [unit, names] of Object.entries({
	year: "year yy yyyy",
	quarter: "quarter qq q",
	month: "month mm m",
	week: "week wk ww",
	day: "day dd d",
	hour: "hour hh h",
	minute: "minute mi n",
	second: "second ss s",
	millisecond: "millisecond ms",
	microsecond: "microsecond us u",
})) {
	for (const name of names.split(" ")) unitNames[name] = unit as IntervalUnit;
}

/** Digits after the point of a second that parts of a second have. */
const unitScale: Partial<Record<IntervalUnit, number>> = { millisecond: 3, microsecond: 6 };

const dayNumbers: Partial<Record<IntervalUnit, (index: number) => number>> = {
	year: (index) => yearOf[index]!,
	quarter: (index) => yearOf[index]! * 4 + quarterOf(index),
	month: (index) => yearOf[index]! * 12 + monthOf[index]!,
	week: relativeWeek,
	day: (index) => index - epochIndex,
};

/** The number of the unit that each row is in, counted from some moment in the past. */
function unitNumbers(moment: Argument, unit: IntervalUnit, zone: TimeZone): ArrayLike<number> {
	const { type } = moment;
	const ofDay = dayNumbers[unit];
	if (ofDay) {
		const numbers = dayIndexesOf(moment, zone);
		for (let row = 0; row < numbers.length; row++) numbers[row] = ofDay(numbers[row]!);
		// Days of the type `datetime` have 16 bits, which shows just before 1970.
		if (unit === "day" && type.id === "datetime") for (let row = 0; row < numbers.length; row++) numbers[row]! &= 0xffff;
		return numbers;
	}
	if (unit === "second") {
		const times = secondsOfMoment(moment, zone);
		return type.id === "date" ? Uint32Array.from(times) : times;
	}
	const times = isDay(type) ? dayStarts(moment, zone, false) : secondsOfMoment(moment, zone);
	const numbers = Float64Array.from(times, unit === "hour" ? (time) => relativeHour(time, zone) : (time) => Math.floor(time / 60));
	if (isUnsigned(type)) for (let row = 0; row < numbers.length; row++) numbers[row] = numbers[row]! >>> 0;
	return numbers;
}

/** Times as whole seconds and parts of a second. */
class Fractions {
	readonly seconds: ArrayLike<number>;
	/** Absent if there are none. */
	readonly parts: Int32Array | undefined;

	/** Parts of a second have `digits` digits. What is left is cut off, which moves times before 1970 up, unless `down`. */
	constructor(moment: Argument, zone: TimeZone, digits: number, down = false) {
		const { type, column } = moment;
		if (!isDateTime64(type)) {
			this.seconds = secondsOfMoment(moment, zone);
			return;
		}
		const { words } = column.full() as ColumnVector;
		const rows = words.length / 2;
		const seconds = new Float64Array(rows);
		this.seconds = seconds;
		this.parts = new Int32Array(rows);
		const split = new SplitTicks();
		const factor = ticksPerSecond[Math.max(digits - type.scale, 0)]!;
		const divisor = ticksPerSecond[Math.max(type.scale - digits, 0)]!;
		for (let row = 0; row < rows; row++) {
			split.set(words[2 * row]!, words[2 * row + 1]!, type.scale);
			seconds[row] = split.seconds;
			const part = (split.ticks * factor) / divisor;
			this.parts[row] = split.seconds < 0 && !down ? Math.ceil(part) : Math.floor(part);
		}
	}

	part(row: number): number {
		return this.parts ? this.parts[row]! : 0;
	}
}

/** Counts the ends of units between two columns. */
function countUnits(from: Argument, to: Argument, unit: IntervalUnit, fromZone: TimeZone, toZone: TimeZone, rows: number): ColumnVector {
	const result = new ColumnVector("i64", new BigInt64Array(rows));
	const { words } = result;
	const digits = unitScale[unit];
	if (digits !== undefined) {
		const x = new Fractions(from, fromZone, digits);
		const y = new Fractions(to, toZone, digits);
		const perSecond = ticksPerSecond[digits]!;
		for (let row = 0; row < rows; row++) putTicks(words, row, y.seconds[row]! - x.seconds[row]!, y.part(row) - x.part(row), perSecond);
		return result;
	}
	const x = unitNumbers(from, unit, fromZone);
	const y = unitNumbers(to, unit, toZone);
	for (let row = 0; row < rows; row++) putTicks(words, row, y[row]! - x[row]!, 0, 1);
	return result;
}

/** What the clock shows, and the millionths of the second. */
class Clocks {
	readonly clocks: Float64Array;
	readonly #parts: Fractions;

	constructor(moment: Argument, zone: TimeZone) {
		const times = isDay(moment.type) ? dayStarts(moment, zone, false) : secondsOfMoment(moment, zone);
		this.clocks = clocksOf(times, zone);
		this.#parts = new Fractions(moment, zone, 6, true);
	}

	day(row: number): number {
		return Math.floor(Math.max(this.clocks[row]!, 0) / secondsPerDay);
	}

	/** Seconds since the start of a longer unit of so many seconds. */
	seconds(row: number, unit: number): number {
		return Math.max(this.clocks[row]!, 0) % unit;
	}

	micros(row: number): number {
		return this.#parts.part(row);
	}
}

/** Where in its unit a time is, except for parts of a second. */
const placeInUnit: Partial<Record<IntervalUnit, (clocks: Clocks, row: number) => number>> = {
	year(clocks, row) {
		const day = clocks.day(row);
		return (monthOf[day]! * 32 + dayOfMonthOf[day]!) * secondsPerDay + clocks.seconds(row, secondsPerDay);
	},
	quarter(clocks, row) {
		const day = clocks.day(row);
		return (((monthOf[day]! - 1) % 3) * 32 + dayOfMonthOf[day]!) * secondsPerDay + clocks.seconds(row, secondsPerDay);
	},
	month: (clocks, row) => dayOfMonthOf[clocks.day(row)]! * secondsPerDay + clocks.seconds(row, secondsPerDay),
	day: (clocks, row) => clocks.seconds(row, secondsPerDay),
	hour: (clocks, row) => clocks.seconds(row, 3600),
	minute: (clocks, row) => clocks.seconds(row, 60),
	second: () => 0,
};

/** Takes one off the number of units if the last one is not complete. */
function completeUnits(from: Argument, to: Argument, unit: IntervalUnit, fromZone: TimeZone, toZone: TimeZone, rows: number): ColumnVector {
	const result = countUnits(from, to, unit, fromZone, toZone, rows);
	if (unit === "microsecond") return result;
	const data = result.data as BigInt64Array;
	const x = new Clocks(from, fromZone);
	const y = new Clocks(to, toZone);
	const xMicros = new Fractions(from, fromZone, 6);
	const yMicros = new Fractions(to, toZone, 6);
	const weekdays = unit === "week" ? ([dayIndexesOf(from, fromZone), dayIndexesOf(to, toZone)] as const) : undefined;
	const place = placeInUnit[unit];
	for (let row = 0; row < rows; row++) {
		const seconds = yMicros.seconds[row]! - xMicros.seconds[row]!;
		const forward = seconds * 1e6 + yMicros.part(row) - xMicros.part(row) >= 0;
		const first = forward ? x : y;
		const last = forward ? y : x;
		const laterMicros = first.micros(row) > last.micros(row);
		let incomplete: boolean;
		if (weekdays) {
			// The weekdays count in the order of the arguments, and not in that of the times.
			const xDay = dayOfWeek(weekdays[0][row]!);
			const yDay = dayOfWeek(weekdays[1][row]!);
			const hour = Math.floor(first.seconds(row, secondsPerDay) / 3600);
			const lastHour = Math.floor(last.seconds(row, secondsPerDay) / 3600);
			const rest = first.seconds(row, 3600) - last.seconds(row, 3600);
			incomplete = xDay > yDay || (xDay === yDay && hour > lastHour) || (hour === lastHour && (rest > 0 || (rest === 0 && laterMicros)));
		} else if (place) {
			const difference = place(first, row) - place(last, row);
			incomplete = difference > 0 || (difference === 0 && laterMicros);
		} else {
			incomplete = first.micros(row) % 1000 > last.micros(row) % 1000;
		}
		if (incomplete) data[row]! += forward ? -1n : 1n;
	}
	return result;
}

function wrongArgument(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

function checkMoment(name: string, type: DataType, which: string): void {
	if (!isMoment(type)) wrongArgument(`${which} argument for function ${name} must be date, date32, datetime or datetime64`);
}

function defineDifference(name: string, compute: typeof countUnits): FunctionDefinition {
	return {
		name,
		constantArguments: [0, 3],
		returnType(args) {
			if (args.length !== 3 && args.length !== 4) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 3 or 4`,
				);
			}
			if (args[0]!.type.id !== "string") wrongArgument(`First argument for function ${name} (unit) must be string`);
			checkMoment(name, args[1]!.type, "Second");
			checkMoment(name, args[2]!.type, "Third");
			if (args[3] && args[3].type.id !== "string") wrongArgument(`Fourth argument for function ${name} (timezone) must be string`);
			return types.int64;
		},
		execute(args, _type, rows) {
			const [unitName, from, to] = args as [Argument, Argument, Argument];
			const text = (constantValue(unitName) as string).replace(/[A-Z]/g, (letter) => letter.toLowerCase());
			const fromZone = zoneOf(args, 3, 1);
			const toZone = zoneOf(args, 3, 2);
			const unit = Object.hasOwn(unitNames, text) ? unitNames[text] : undefined;
			if (!unit) throw new DbError("BAD_ARGUMENTS", `Function ${name} does not support '${text}' unit`);
			return compute(from, to, unit, fromZone, toZone, rows);
		},
		dynamicResult: types.int64,
	};
}

const timeDiff: FunctionDefinition = {
	name: "time_diff",
	category: "Dates and Times",
	arity: 2,
	returnType(args) {
		checkMoment("time_diff", args[0]!.type, "First");
		checkMoment("time_diff", args[1]!.type, "Second");
		return types.int64;
	},
	execute(args, _type, rows) {
		const [from, to] = args as [Argument, Argument];
		const zone = typeZone(undefined);
		return countUnits(from, to, "second", zone, zone, rows);
	},
	dynamicResult: types.int64,
};

/** Only stands for a condition of a join of streams, which the analysis of the query takes out. */
const dateDiffWithin: FunctionDefinition = {
	name: "date_diff_within",
	arity: 0,
	returnType: () => types.uint64,
	execute(_args, resultType, rows) {
		if (rows > 0) throw new DbError("LOGICAL_ERROR", "Function date_diff_within shall not be invoked directly");
		return resultType.createColumn();
	},
};

register(defineDifference("date_diff", countUnits), defineDifference("age", completeUnits), timeDiff, dateDiffWithin);
