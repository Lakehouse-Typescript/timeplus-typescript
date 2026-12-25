import { type ColumnConst, type ColumnString, ColumnVector } from "../../columns/index.ts";
import { bytesToString } from "../../common/bstr.ts";
import { daysInMonth } from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import { TimeZone } from "../../common/time-zone.ts";
import { DateTimeType, getServerTimeZone } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type ArgumentInfo, constantValue, type FunctionContext, type FunctionDefinition } from "../function.ts";
import { jodaTokens, unsupported } from "./format-pieces.ts";
import { monthNames, weekdayNames } from "./names.ts";

const firstYear = 1970;
const lastYear = 2106;
const secondsPerDay = 86400;

const lowerMonths = monthNames.map((name) => name.toLowerCase());
const lowerWeekdays = weekdayNames.map((name) => name.toLowerCase());

const lower = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

function wrong(message: string): never {
	throw new DbError("CANNOT_PARSE_DATETIME", message);
}

const isYear = (year: number) => year >= firstYear && year <= lastYear;
const isLeapYear = (year: number) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

/** Days from 1970-01-01 to a day of a year that is not before 1970. */
function daysOfDate(year: number, month: number, day: number): number {
	if (!(isYear(year) && day <= daysInMonth(year, month))) {
		wrong(`Invalid date, year:${year} month:${month} day:${day}`);
	}
	return Date.UTC(year, month - 1, day) / 1000 / secondsPerDay;
}

/** Reads the parts of one time after the other, and puts them together. */
class TimeParser {
	#chars: Uint8Array = new Uint8Array(0);
	#start = 0;
	#at = 0;
	#end = 0;

	#year = 1970;
	#hasYear = false;
	#month = 1;
	#day = 1;
	#week = 1;
	#weekday = 1;
	#dayOfYear = 1;
	/** What the day is made of, which is decided by the part that came last. */
	#dayFrom: "month" | "week" | "year" = "month";
	#hour = 0;
	#halfDay = false;
	#afternoon = false;
	#minute = 0;
	#second = 0;
	#offset: number | undefined;

	/** Starts with bytes `[start, end)`. */
	reset(chars: Uint8Array, start: number, end: number): void {
		this.#chars = chars;
		this.#start = start;
		this.#at = start;
		this.#end = end;
		this.#year = 1970;
		this.#hasYear = false;
		this.#month = 1;
		this.#day = 1;
		this.#week = 1;
		this.#weekday = 1;
		this.#dayOfYear = 1;
		this.#dayFrom = "month";
		this.#hour = 0;
		this.#halfDay = false;
		this.#afternoon = false;
		this.#minute = 0;
		this.#second = 0;
		this.#offset = undefined;
	}

	/** Seconds since 1970. */
	finish(zone: TimeZone): number {
		if (this.#at < this.#end) {
			wrong(`Invalid format input ${bytesToString(this.#chars, this.#start, this.#end)} is malformed at ${this.#rest()}`);
		}
		const hour = this.#hour + (this.#halfDay && this.#afternoon ? 12 : 0);
		const time = this.#days() * secondsPerDay + hour * 3600 + this.#minute * 60 + this.#second;
		// As in Proton, the difference from UTC is looked up for the time on the clock taken as UTC.
		const offset = this.#offset ?? zone.offsetAt(time);
		if (time < offset) throw new DbError("VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE", "Seconds since epoch is negative");
		return time - offset;
	}

	#days(): number {
		const year = this.#year;
		if (this.#dayFrom === "month") return daysOfDate(year, this.#month, this.#day);
		if (this.#dayFrom === "year") {
			if (!isYear(year) || this.#dayOfYear > (isLeapYear(year) ? 366 : 365)) {
				wrong(`Invalid day of year, year:${year} day of year:${this.#dayOfYear}`);
			}
			return daysOfDate(year, 1, 1) + this.#dayOfYear - 1;
		}
		if (!isYear(year)) wrong(`Invalid week year ${year}`);
		// The first week is the one with January 4th.
		const day = daysOfDate(year, 1, 4);
		return day - ((day + 3) % 7) + 7 * (this.#week - 1) + this.#weekday - 1;
	}

	#rest(): string {
		return bytesToString(this.#chars, this.#at, this.#end);
	}

	need(count: number, fragment: string, message: string): void {
		if (this.#at + count <= this.#end) return;
		throw new DbError("NOT_ENOUGH_SPACE", `Unable to parse fragment ${fragment} from ${this.#rest()} because ${message}`);
	}

	/** Checks a range and gives the number back. */
	#within(value: number, first: number, last: number, what: string): number {
		if (value >= first && value <= last) return value;
		return wrong(`Value ${value} for ${what} must be in the range [${first}, ${last}]`);
	}

	text(expected: string): void {
		this.need(expected.length, "LITERAL", "insufficient space to parse literal");
		const given = bytesToString(this.#chars, this.#at, this.#at + expected.length);
		if (given !== expected) {
			wrong(`Unable to parse fragment LITERAL from ${this.#rest()} because literal ${expected} is expected but ${given} provided`);
		}
		this.#at += expected.length;
	}

	char(expected: string, fragment: string): void {
		const given = (this.#chars[this.#at]! << 24) >> 24;
		if (given !== expected.charCodeAt(0)) {
			if (given < 0) throw new DbError("STD_EXCEPTION", "basic_string");
			// Proton puts as many characters with code 1 into the message as the codes say.
			const signs = (code: number) => "\x01".repeat(code);
			const what = `char ${signs(expected.charCodeAt(0))} is expected but ${signs(given)} provided`;
			wrong(`Unable to parse fragment ${fragment} from ${this.#rest()} because ${what}`);
		}
		this.#at++;
	}

	/** Reads so many digits. Other characters count as if they were digits, by their code. */
	digits(count: number): number {
		let number = 0;
		for (let i = 0; i < count; i++) number = number * 10 + ((this.#chars[this.#at++]! << 24) >> 24) - 48;
		return number;
	}

	fixedNumber(count: 2 | 3 | 4, fragment: string): number {
		this.need(count, fragment, `readNumber${count === 3 ? 4 : count} requires size >= ${count}`);
		return this.digits(count);
	}

	/** Reads at most so many digits, and at least one. A year that is written with two digits is in 1970 to 2069. */
	number(most: number, fragment: string, { signed = false, shortYear = false } = {}): number {
		const sign = signed && this.#at < this.#end ? this.#chars[this.#at] : undefined;
		if (sign === 45 || sign === 43) this.#at++;
		const start = this.#at;
		const end = Math.min(this.#end, start + most);
		let number = 0;
		while (this.#at < end) {
			const digit = this.#chars[this.#at]! - 48;
			if (digit < 0 || digit > 9) break;
			number = number * 10 + digit;
			this.#at++;
		}
		if (this.#at === start) wrong(`Unable to parse fragment ${fragment} from ${this.#rest()} because read number failed`);
		if (shortYear && this.#at === start + 2) number += number >= 70 ? 1900 : 2000;
		if (sign === 45) number = -number;
		if (number < -(2 ** 31) || number >= 2 ** 31) {
			const digits = bytesToString(this.#chars, start, this.#at);
			wrong(`Unable to parse fragment ${fragment} from ${digits} because number is out of range of Int32`);
		}
		return number;
	}

	/** Reads letters in lower case. */
	#letters(count: number): string {
		return lower(bytesToString(this.#chars, this.#at, this.#at + count));
	}

	/**
	 * Reads the first three letters of a name and gives its number from 1. If `whole`, the rest has to follow; `optional` takes it if it is there.
	 */
	#name(names: readonly string[], fragment: string, rest: "none" | "optional" | "whole", unknown: (letters: string) => string): number {
		const letters = this.#letters(3);
		const index = names.findIndex((name) => name.startsWith(letters));
		if (index < 0) {
			const part = rest === "whole" ? "first part of fragment" : "fragment";
			wrong(`Unable to parse ${part} ${fragment} from ${this.#rest()} because of unknown ${unknown(letters)}`);
		}
		this.#at += 3;
		if (rest === "none") return index + 1;
		const missing = names[index]!.slice(3);
		if (rest === "whole") {
			const reader = names === lowerMonths ? "mysqlMonthOfYearTextLong" : "mysqlDayOfWeekTextLong";
			this.need(missing.length, fragment, `${reader} requires the second parg size >= ${missing.length}`);
			const found = this.#letters(missing.length);
			if (found !== missing) {
				wrong(`Unable to parse second part of fragment ${fragment} from ${this.#rest()} because of unknown ${unknown(letters + found)}`);
			}
			this.#at += missing.length;
		} else if (this.#at + missing.length <= this.#end && this.#letters(missing.length) === missing) this.#at += missing.length;
		return index + 1;
	}

	monthName(fragment: string, rest: "none" | "optional" | "whole"): void {
		const text = rest === "none" ? "short text " : "text: ";
		this.setMonth(this.#name(lowerMonths, fragment, rest, (letters) => `month of year ${text}${letters}`));
	}

	weekdayName(fragment: string, rest: "none" | "optional" | "whole"): void {
		const text = (letters: string) => (rest === "none" ? `short text ${letters} ` : `text: ${letters}`);
		this.setWeekday(this.#name(lowerWeekdays, fragment, rest, (letters) => `day of week ${text(letters)}`));
	}

	era(): void {
		const era = this.#letters(2);
		if (era === "bc") wrong("Era BC exceeds the range of DateTime");
		if (era !== "ad") wrong(`Unknown era ${era}`);
		this.#at += 2;
	}

	halfOfDay(): void {
		const half = this.#letters(2);
		if (half !== "am" && half !== "pm") wrong(`Unknown half day of day: ${half}`);
		this.#afternoon = half === "pm";
		this.#at += 2;
	}

	offset(fragment: string): void {
		const sign = this.#chars[this.#at];
		if (sign !== 45 && sign !== 43) {
			const given = bytesToString(this.#chars, this.#at, this.#at + 1);
			wrong(`Unable to parse fragment ${fragment} from ${this.#rest()} because of unknown sign time zone offset: ${given}`);
		}
		this.#at++;
		const hours = this.digits(2);
		const seconds = hours * 3600 + this.digits(2) * 60;
		this.#offset = sign === 45 ? -seconds : seconds;
	}

	dayWithSpace(): void {
		if (this.#chars[this.#at] === 32) {
			this.#at++;
			this.setDay(this.digits(1));
		} else this.setDay(this.digits(2));
	}

	setCentury(century: number): void {
		this.#year = this.#within(century, 19, 21, "century") * 100;
		this.#hasYear = true;
	}

	setYear(year: number, ofWeeks = false): void {
		this.#year = this.#within(year, firstYear, lastYear, "year");
		this.#hasYear = true;
		if (ofWeeks) this.#dayFrom = "week";
	}

	setShortYear(year: number): void {
		this.#within(year, 0, 99, "year2");
		this.setYear(year + (year >= 70 ? 1900 : 2000));
	}

	/** Without a year the time is in 2000. */
	#setDayFrom(what: "month" | "week" | "year"): void {
		this.#dayFrom = what;
		if (!this.#hasYear) this.#year = 2000;
		this.#hasYear = true;
	}

	setMonth(month: number): void {
		this.#month = this.#within(month, 1, 12, "month of year");
		this.#setDayFrom("month");
	}

	setDay(day: number): void {
		this.#day = this.#within(day, 1, 31, "day of month");
		this.#setDayFrom("month");
	}

	setWeek(week: number): void {
		this.#week = this.#within(week, 1, 53, "week of week year");
		this.#setDayFrom("week");
	}

	setWeekday(day: number): void {
		this.#weekday = this.#within(day, 1, 7, "day of week");
		this.#setDayFrom("week");
	}

	setDayOfYear(day: number): void {
		this.#dayOfYear = this.#within(day, 1, 366, "day of year");
		this.#setDayFrom("year");
	}

	/** The hour of the day or of half a day, which starts with 0 or with 1. */
	setHour(hour: number, halfDay = false, fromOne = false): void {
		const hours = halfDay ? 12 : 24;
		const first = fromOne ? 1 : 0;
		const last = first + hours - 1;
		if (hour < first || hour > last) {
			const kind = `if_hour_of_half_day=${halfDay} and hour_starts_at_1=${fromOne}`;
			wrong(`Value ${this.#hour} for hour must be in the range [${last}, ${first}] ${kind}`);
		}
		this.#hour = hour % hours;
		this.#halfDay = halfDay;
	}

	setMinute(minute: number): void {
		this.#minute = this.#within(minute, 0, 59, "minute");
	}

	setSecond(second: number): void {
		this.#second = this.#within(second, 0, 59, "second");
	}
}

/** Reads one part. `fragment` is what the part looks like in the format, for messages. */
type Step = (parser: TimeParser, fragment: string) => void;

const twoDigits =
	(set: (parser: TimeParser, value: number) => void): Step =>
	(parser, fragment) =>
		set(parser, parser.fixedNumber(2, fragment));

const month = twoDigits((parser, value) => parser.setMonth(value));
const shortYear = twoDigits((parser, value) => parser.setShortYear(value));
const longYear: Step = (parser, fragment) => parser.setYear(parser.fixedNumber(4, fragment));
const hour12 = twoDigits((parser, value) => parser.setHour(value, true, true));
const hour24 = twoDigits((parser, value) => parser.setHour(value));
const minute = twoDigits((parser, value) => parser.setMinute(value));
const second = twoDigits((parser, value) => parser.setSecond(value));

/** A part that is checked for its length first. */
const sized =
	(size: number, name: string, read: Step): Step =>
	(parser, fragment) => {
		parser.need(size, fragment, `${name} requires size >= ${size}`);
		read(parser, fragment);
	};

const mysqlSteps: Record<string, Step> = {
	a: sized(3, "mysqlDayOfWeekTextShort", (parser, fragment) => parser.weekdayName(fragment, "none")),
	b: sized(3, "mysqlMonthOfYearTextShort", (parser, fragment) => parser.monthName(fragment, "none")),
	c: month,
	C: twoDigits((parser, value) => parser.setCentury(value)),
	d: twoDigits((parser, value) => parser.setDay(value)),
	D: sized(8, "mysqlAmericanDate", (parser, fragment) => {
		const monthOfYear = parser.digits(2);
		parser.char("/", fragment);
		parser.setMonth(monthOfYear);
		const day = parser.digits(2);
		parser.char("/", fragment);
		parser.setDay(day);
		// Proton does not add the century, so that this always fails.
		parser.setYear(parser.digits(2));
	}),
	e: sized(2, "mysqlDayOfMonthSpacePadded", (parser) => parser.dayWithSpace()),
	F: sized(10, "mysqlISO8601Date", (parser, fragment) => {
		const year = parser.digits(4);
		parser.char("-", fragment);
		const monthOfYear = parser.digits(2);
		parser.char("-", fragment);
		const day = parser.digits(2);
		parser.setYear(year);
		parser.setMonth(monthOfYear);
		parser.setDay(day);
	}),
	g: shortYear,
	G: longYear,
	j: (parser, fragment) => parser.setDayOfYear(parser.fixedNumber(3, fragment)),
	m: month,
	u: sized(1, "mysqlDayOfWeek", (parser) => parser.setWeekday(parser.digits(1))),
	V: twoDigits((parser, value) => parser.setWeek(value)),
	w: sized(1, "mysqlDayOfWeek", (parser) => parser.setWeekday(parser.digits(1) || 7)),
	W: sized(6, "mysqlDayOfWeekTextLong", (parser, fragment) => parser.weekdayName(fragment, "whole")),
	y: shortYear,
	Y: longYear,
	z: sized(5, "mysqlTimezoneOffset", (parser, fragment) => parser.offset(fragment)),
	p: sized(2, "mysqlAMPM", (parser) => parser.halfOfDay()),
	r: sized(8, "mysqlHHMM12", (parser, fragment) => {
		const hour = parser.digits(2);
		parser.char(":", fragment);
		parser.setHour(hour, true, true);
		const minuteOfHour = parser.digits(2);
		parser.char(" ", fragment);
		parser.setMinute(minuteOfHour);
		parser.halfOfDay();
	}),
	R: sized(5, "mysqlHHMM24", (parser, fragment) => {
		const hour = parser.digits(2);
		parser.char(":", fragment);
		parser.setHour(hour);
		parser.setMinute(parser.digits(2));
	}),
	s: second,
	S: second,
	T: sized(8, "mysqlISO8601Time", (parser, fragment) => {
		const hour = parser.digits(2);
		parser.char(":", fragment);
		const minuteOfHour = parser.digits(2);
		parser.char(":", fragment);
		const secondOfMinute = parser.digits(2);
		parser.setHour(hour);
		parser.setMinute(minuteOfHour);
		parser.setSecond(secondOfMinute);
	}),
	h: hour12,
	H: hour24,
	i: minute,
	I: hour12,
	k: hour24,
	l: hour12,
};
const fullMonth = sized(3, "mysqlMonthOfYearTextLong", (parser, fragment) => parser.monthName(fragment, "whole"));

const mysqlTexts: Record<string, string> = { t: "\t", n: "\n", "%": "%" };
const mysqlUnsupported: Record<string, string> = {
	Q: "quarter",
	f: "fractional seconds",
	U: "WEEK (Sun-Sat)",
	v: "WEEK (Mon-Sun)",
	x: "YEAR for week (Mon-Sun)",
	X: "YEAR for week (Sun-Sat)",
};

type Reader = (parser: TimeParser) => void;

const literal =
	(text: string): Reader =>
	(parser) =>
		parser.text(text);

function mysqlReaders(format: string, monthIsName: boolean, functionName: string): Reader[] {
	return Array.from(format.matchAll(/%([\s\S]?)|[^%]+/g), ([fragment, letter]): Reader => {
		if (letter === undefined) return literal(fragment);
		if (letter === "") {
			throw new DbError("BAD_ARGUMENTS", "'%' must not be the last character in the format string, use '%%' instead");
		}
		if (Object.hasOwn(mysqlTexts, letter)) return literal(mysqlTexts[letter]!);
		if (Object.hasOwn(mysqlUnsupported, letter)) unsupported(mysqlUnsupported[letter]!);
		const step = letter === "M" ? (monthIsName ? fullMonth : minute) : Object.hasOwn(mysqlSteps, letter) && mysqlSteps[letter];
		if (step) return (parser) => step(parser, fragment);
		throw new DbError("BAD_ARGUMENTS", `Incorrect syntax '${format}', symbol is not supported '${letter}' for function ${functionName}`);
	});
}

/** A number with about as many digits as there are letters. `count` is how many times the letter is repeated. */
const upTo =
	(least: number, set: (parser: TimeParser, value: number) => void) =>
	(count: number): Step =>
	(parser, fragment) =>
		set(parser, parser.number(Math.max(count, least), fragment));

const year =
	(signed: boolean, ofWeeks = false) =>
	(count: number): Step =>
	(parser, fragment) =>
		parser.setYear(parser.number(count, fragment, { signed, shortYear: count === 2 }), ofWeeks);

const jodaSteps: Record<string, (count: number) => Step> = {
	G: () => sized(2, "jodaEra", (parser) => parser.era()),
	C: upTo(1, (parser, value) => parser.setCentury(value)),
	Y: year(false),
	x: year(true, true),
	w: upTo(2, (parser, value) => parser.setWeek(value)),
	e: upTo(1, (parser, value) => parser.setWeekday(value)),
	E: () => sized(3, "jodaDayOfWeekText", (parser, fragment) => parser.weekdayName(fragment, "optional")),
	y: year(true),
	D: upTo(3, (parser, value) => parser.setDayOfYear(value)),
	M: (count) =>
		count <= 2
			? upTo(2, (parser, value) => parser.setMonth(value))(count)
			: sized(3, "jodaMonthOfYearText", (parser, fragment) => parser.monthName(fragment, "optional")),
	d: upTo(2, (parser, value) => parser.setDay(value)),
	a: () => sized(2, "jodaHalfDayOfDay", (parser) => parser.halfOfDay()),
	K: upTo(2, (parser, value) => parser.setHour(value, true)),
	h: upTo(2, (parser, value) => parser.setHour(value, true, true)),
	H: upTo(2, (parser, value) => parser.setHour(value)),
	k: upTo(2, (parser, value) => parser.setHour(value, false, true)),
	m: upTo(2, (parser, value) => parser.setMinute(value)),
	s: upTo(2, (parser, value) => parser.setSecond(value)),
	S: () => unsupported("fractional seconds"),
	z: () => unsupported("timezone"),
	Z: () => unsupported("timezone offset id"),
};

function jodaReaders(format: string): Reader[] {
	return Array.from(jodaTokens(format), (token): Reader[] => {
		// Quoted text is compared one character after the other.
		if ("text" in token) return token.quoted ? Array.from(token.text, literal) : [literal(token.text)];
		const { letter, count } = token;
		const fragment = letter.repeat(count);
		const step = Object.hasOwn(jodaSteps, letter) ? jodaSteps[letter]!(count) : unsupported(fragment);
		return [(parser) => step(parser, fragment)];
	}).flat();
}

function defineParse(name: string, aliases: readonly string[], defaultFormat: string, isJoda: boolean): FunctionDefinition {
	const zoneOf = (arg: ArgumentInfo | undefined) => TimeZone.get((constantValue(arg) as string) || getServerTimeZone());
	const readers = (format: string, { settings }: FunctionContext) =>
		isJoda ? jodaReaders(format) : mysqlReaders(format, settings.bool("formatdatetime_parsedatetime_m_is_month_name"), name);
	return {
		name,
		aliases,
		constantArguments: [1, 2],
		returnType(args) {
			if (args.length < 1 || args.length > 3) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 1, 2 or 3`,
				);
			}
			const position = args.findIndex(({ type }) => type.id !== "string");
			if (position >= 0) {
				const which = ["first", "second", "third"][position];
				const message = `Illegal type ${args[0]!.type.name} of ${which} argument of function ${name}. Should be String`;
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
			}
			return new DateTimeType(zoneOf(args[2]).name);
		},
		execute(args, resultType, rows, context) {
			const zone = TimeZone.get((resultType as DateTimeType).timeZone);
			const steps = readers(args[1] ? (constantValue(args[1]) as string) : defaultFormat, context);
			const { column } = args[0]!;
			const { offsets, chars } = (column.isConst ? (column as ColumnConst).data : column) as ColumnString;
			const result = new Uint32Array(rows);
			const parser = new TimeParser();
			for (let row = 0; row < rows; row++) {
				const at = column.isConst ? 0 : row;
				parser.reset(chars, offsets[at]!, offsets[at + 1]!);
				for (const step of steps) step(parser);
				result[row] = parser.finish(zone);
			}
			return new ColumnVector("u32", result);
		},
	};
}

register(
	defineParse("parse_datetime", ["TO_UNIXTIME"], "%Y-%m-%d %H:%M:%S", false),
	defineParse("parse_datetime_in_joda_syntax", [], "yyyy-MM-dd HH:mm:ss", true),
);
