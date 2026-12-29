/** Reads dates and times in many forms, as `parse_datetime_best_effort` does. */

import type { ByteReader } from "./bytes.ts";
import { isLeapYear } from "./days.ts";
import { DbError } from "./errors.ts";
import { TimeZone } from "./time-zone.ts";

const utc = TimeZone.get("UTC");
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const weekDays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const monthDays = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const maxDigits = 19;
const digits = new Uint8Array(maxDigits);

function readDigits(input: ByteReader): number {
	const { bytes, end } = input;
	let count = 0;
	while (input.position < end && count < maxDigits) {
		const digit = bytes[input.position]! - 48;
		if (digit < 0 || digit > 9) break;
		digits[count++] = digit;
		input.position++;
	}
	return count;
}

/** The number that some of the digits make. */
function number(from: number, count: number): number {
	let value = 0;
	for (let i = from; i < from + count; i++) value = value * 10 + digits[i]!;
	return value;
}

/** Reads up to `most` letters and makes them lower case. */
function readLetters(input: ByteReader, most: number): string {
	let text = "";
	while (text.length < most) {
		const byte = input.peek();
		if (!((byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122))) break;
		text += String.fromCharCode(byte | 32);
		input.position++;
	}
	return text;
}

/** Takes the byte if it comes next. */
function take(input: ByteReader, char: string): boolean {
	return input.tryText(char);
}

function takeDateDelimiter(input: ByteReader): boolean {
	return take(input, "/") || take(input, ".") || take(input, "-");
}

/** What a text says. Two parts that set the same field add up, as they do in Proton. */
class BestEffortParser {
	readonly input: ByteReader;
	/** Months come before days in `01/02/2020`. */
	readonly american: boolean;
	seconds = 0;
	/** The fraction of the second as a number and the count of its digits. */
	fraction = 0n;
	fractionDigits = 0;

	#year = 0;
	#month = 0;
	#day = 0;
	#hour = 0;
	#minute = 0;
	#second = 0;
	#hasTime = false;
	#hasComma = false;
	#isAm = false;
	#isPm = false;
	#hasOffset = false;
	#offsetNegative = false;
	#offsetHour = 0;
	#offsetMinute = 0;

	constructor(input: ByteReader, american: boolean) {
		this.input = input;
		this.american = american;
	}

	/** Returns the text of the error if the text is no time. */
	parse(zone: TimeZone): string | undefined {
		const { input } = this;
		while (!input.atEnd) {
			if ((this.#year !== 0) !== this.#hasTime && take(input, ",")) this.#hasComma = true;
			let next: Step = "none";
			if (this.#year === 0 || !this.#hasTime) next = this.#readNumbers();
			if (next === "none") next = this.#readOther();
			if (next === "done") return undefined;
			if (next === "stop") break;
			if (typeof next === "object") return next.error;
		}
		return this.#finish(zone);
	}

	#readNumbers(): Step {
		const count = readDigits(this.input);
		const isFirst = this.#year === 0 && !this.#hasTime;
		if (count === 0) return "none";
		if (isFirst && (count === 13 || count === 10 || count === 9)) {
			this.seconds = number(0, Math.min(count, 10));
			if (count === 13) {
				this.fraction = BigInt(number(10, 3));
				this.fractionDigits = 3;
			}
			return "done";
		}
		if (isFirst && count === 14) {
			this.#addDate();
			this.#addTime(8);
			return "next";
		}
		if (count === 8 && this.#year === 0) {
			this.#addDate();
			return "next";
		}
		if (count === 6) {
			if (this.#year === 0 && this.#month === 0) {
				this.#year = number(0, 4);
				this.#month = number(4, 2);
			} else if (!this.#hasTime) this.#addTime(0);
			else return error("ambiguous 6 digits, it can be YYYYMM or hhmmss");
			return "next";
		}
		if (count === 4 && this.#year === 0) return this.#readAfterYear();
		if (count > 2) return error(`unexpected number of decimal digits: ${count}`);

		const value = number(0, count);
		if (take(this.input, ":")) return this.#readAfterHour(value);
		if (takeDateDelimiter(this.input)) return this.#readAfterDay(value);
		if (this.#day !== 0) this.#hour = value;
		else this.#day = value;
		return "next";
	}

	#addDate(): void {
		this.#year = number(0, 4);
		this.#month = (this.#month + number(4, 2)) & 0xff;
		this.#day = (this.#day + number(6, 2)) & 0xff;
	}

	#addTime(from: number): void {
		this.#hour = (this.#hour + number(from, 2)) & 0xff;
		this.#minute = (this.#minute + number(from + 2, 2)) & 0xff;
		this.#second = (this.#second + number(from + 4, 2)) & 0xff;
		this.#hasTime = true;
	}

	/** After `YYYY`: maybe the month and the day. */
	#readAfterYear(): Step {
		const { input } = this;
		this.#year = number(0, 4);
		if (input.atEnd) return "next";
		const delimiter = input.peek();
		// Bytes from 128 on are negative numbers in Proton.
		if (delimiter < 32 || delimiter > 127 || ",;'\"".includes(String.fromCharCode(delimiter))) return "stop";
		if (this.#month !== 0) return "next";
		input.position++;
		let count = readDigits(input);
		if (count !== 1 && count !== 2) {
			return delimiter === 32 ? "next" : error(`unexpected number of decimal digits after year: ${count}`);
		}
		this.#month = number(0, count);
		if (this.#day !== 0 || input.peek() !== delimiter) return "next";
		input.position++;
		count = readDigits(input);
		if (count !== 1 && count !== 2) {
			return delimiter === 32 ? "next" : error(`unexpected number of decimal digits after year and month: ${count}`);
		}
		this.#day = number(0, count);
		return "next";
	}

	/** After `hh:`. */
	#readAfterHour(hour: number): Step {
		if (this.#hasTime) return error("time component is duplicated");
		this.#hour = hour;
		this.#hasTime = true;
		let count = readDigits(this.input);
		if (count !== 1 && count !== 2) return error(`unexpected number of decimal digits after hour: ${count}`);
		this.#minute += number(0, count);
		if (!take(this.input, ":")) return "next";
		count = readDigits(this.input);
		if (count !== 1 && count !== 2) return error(`unexpected number of decimal digits after hour and minute: ${count}`);
		this.#second += number(0, count);
		return "next";
	}

	/** After `DD/`, or `MM/` in the American order. */
	#readAfterDay(first: number): Step {
		const { input } = this;
		if (this.#day !== 0) return error("day of month is duplicated");
		if (this.#month !== 0) return error("month is duplicated");
		let count = readDigits(input);
		if (this.american) {
			if (count !== 1 && count !== 2) return error(`unexpected number of decimal digits after month: ${count}`);
			this.#month = first;
			this.#day = number(0, count);
		} else {
			this.#day = first;
			if (count === 0) {
				const letters = readLetters(input, 9);
				if (letters.length < 3) return error(`unexpected number of alphabetical characters after day of month: ${letters.length}`);
				this.#month = months.indexOf(letters.slice(0, 3)) + 1;
				if (this.#month === 0) {
					const text = String.fromCharCode(...input.bytes.subarray(input.position - letters.length, input.position)).slice(0, 3);
					return error(`alphabetical characters after day of month don't look like month: ${text}`);
				}
			} else if (count > 2) return error(`unexpected number of decimal digits after day of month: ${count}`);
			else this.#month = number(0, count);
		}
		if (this.#month > 12) [this.#month, this.#day] = [this.#day, this.#month];
		// After letters no digits are looked for, so in `01-Jan2020` the year is not seen.
		if (!takeDateDelimiter(input)) return count === 0 ? "none" : "next";
		if (this.#year !== 0) return error("year component is duplicated");
		count = readDigits(input);
		if (count === 4) this.#year = number(0, 4);
		else if (count === 2) this.#year = number(0, 2) + (number(0, 2) >= 70 ? 1900 : 2000);
		else return error(`unexpected number of decimal digits after day of month and month: ${count}`);
		return "next";
	}

	/** Everything that does not start with a digit, or that comes after the date and the time. */
	#readOther(): Step {
		const { input } = this;
		const byte = input.peek();
		if (byte === 32 || (byte === 84 && this.#year !== 0 && !this.#hasTime)) {
			input.position++;
			return "next";
		}
		if (take(input, "Z")) {
			this.#hasOffset = true;
			return "next";
		}
		if (byte === 46) {
			if (!this.#hasTime) return error("unexpected point symbol");
			input.position++;
			const count = Math.min(readDigits(input), 18);
			let value = this.fraction;
			for (let i = 0; i < count; i++) value = value * 10n + BigInt(digits[i]!);
			this.fraction = BigInt.asIntN(64, value);
			this.fractionDigits = count;
			return "next";
		}
		if (byte === 43 || byte === 45) {
			input.position++;
			return this.#readOffset(byte === 45);
		}
		return this.#readWord();
	}

	/** After `+` or `-`: an offset from UTC, or `hhmmss`. */
	#readOffset(negative: boolean): Step {
		let count = readDigits(this.input);
		if (count === 6 && !this.#hasTime && this.#year !== 0 && this.#month !== 0 && this.#day !== 0) {
			this.#addTime(0);
			return "next";
		}
		this.#hasOffset = true;
		if (negative) this.#offsetNegative = true;
		if (count === 0 || count > 4) return error(`unexpected number of decimal digits for time zone offset: ${count}`);
		const hours = count % 2 === 0 ? 2 : 1;
		this.#offsetHour = (this.#offsetHour + number(0, hours)) & 0xff;
		if (count > 2) this.#offsetMinute = (this.#offsetMinute + number(hours, 2)) & 0xff;
		else if (take(this.input, ":")) {
			count = readDigits(this.input);
			if (count !== 1 && count !== 2) return error(`unexpected number of decimal digits for time zone offset in minutes: ${count}`);
			this.#offsetMinute = (this.#offsetMinute + number(0, count)) & 0xff;
		}
		return "next";
	}

	#readWord(): Step {
		const word = readLetters(this.input, 3);
		if (word === "") return "stop";
		if (word.length === 1) return error("unexpected alphabetical character");
		if (word === "am" || word === "pm") {
			if (word === "am") this.#isAm = true;
			else this.#isPm = true;
			return "next";
		}
		const month = months.indexOf(word) + 1;
		if (month > 0) this.#month = month;
		else if (word === "utc" || word === "gmt") this.#hasOffset = true;
		else if (word === "msk" || word === "msd") {
			this.#hasOffset = true;
			this.#offsetHour = word === "msk" ? 3 : 4;
		} else if (weekDays.includes(word)) take(this.input, ",");
		else return error("unexpected word");
		return "next";
	}

	#finish(zone: TimeZone): string | undefined {
		const found = { year: this.#year, month: this.#month, day: this.#day };
		if (this.#hasComma && !(this.#hasTime && found.year && found.month && found.day)) return `${prefix}unexpected word after Date`;
		if (!found.year && !found.month && !found.day && !this.#hasTime) {
			return `${prefix}neither Date nor Time was parsed successfully`;
		}
		const year = found.year || 2000;
		const month = found.month || 1;
		const day = found.day || 1;
		const last = month === 2 && !isLeapYear(year) ? 28 : (monthDays[month - 1] ?? 0);
		if (day > last) return `${prefix}unexpected date: ${year}-${month}-${day}`;

		let hour = this.#hour;
		if (this.#isAm && hour === 12) hour = 0;
		if (this.#isPm && hour < 12) hour += 12;
		if (!this.#hasOffset) this.seconds = zone.makeTime(year, month, day, hour, this.#minute, this.#second);
		else {
			const offset = this.#offsetHour * 3600 + this.#offsetMinute * 60;
			this.seconds = utc.makeTime(year, month, day, hour, this.#minute, this.#second) + (this.#offsetNegative ? offset : -offset);
		}
		return undefined;
	}
}

/** What comes after a step: go on, try something else, stop reading, be done with a unix timestamp, or fail. */
type Step = "next" | "none" | "stop" | "done" | { error: string };

const prefix = "Cannot read DateTime: ";

function error(message: string): Step {
	return { error: prefix + message };
}

function parse(input: ByteReader, zone: TimeZone, american: boolean, throws: boolean): BestEffortParser | undefined {
	const parser = new BestEffortParser(input, american);
	const message = parser.parse(zone);
	if (message === undefined) return parser;
	if (throws) throw new DbError("CANNOT_PARSE_DATETIME", message);
	return undefined;
}

function toTicks({ seconds, fraction, fractionDigits }: BestEffortParser, scale: number): bigint {
	const ticks =
		fractionDigits > scale ? fraction / 10n ** BigInt(fractionDigits - scale) : fraction * 10n ** BigInt(scale - fractionDigits);
	const perSecond = 10n ** BigInt(scale);
	const whole = BigInt(seconds) * perSecond;
	// A calendar fraction counts forward from the whole second, also before 1970.
	const value = whole + (BigInt.asIntN(64, ticks) % perSecond);
	if (BigInt.asIntN(64, value) !== value) throw new DbError("DECIMAL_OVERFLOW", "Decimal math overflow");
	return value;
}

/** Reads a time in about any form. Gives seconds since 1970, which need not fit a `datetime`. `american` reads `01/02/2020` as January 2. */
export function parseDateTimeBestEffort(input: ByteReader, zone: TimeZone, american = false): number {
	return parse(input, zone, american, true)!.seconds;
}

/** Like {@link parseDateTimeBestEffort}, but gives undefined where that throws. */
export function tryParseDateTimeBestEffort(input: ByteReader, zone: TimeZone, american = false): number | undefined {
	return parse(input, zone, american, false)?.seconds;
}

/** Like {@link parseDateTimeBestEffort}, for `datetime64`. */
export function parseDateTime64BestEffort(input: ByteReader, scale: number, zone: TimeZone, american = false): bigint {
	return toTicks(parse(input, zone, american, true)!, scale);
}

export function tryParseDateTime64BestEffort(input: ByteReader, scale: number, zone: TimeZone, american = false): bigint | undefined {
	const parser = parse(input, zone, american, false);
	return parser && toTicks(parser, scale);
}
