/** Dates and times as text: how Proton reads and writes them. */

import type { ByteReader, ByteWriter } from "./bytes.ts";
import { dayIndex, dayOfMonthOf, epochIndex, indexOfDate, minYear, monthOf, secondsPerDay, yearOf } from "./days.ts";
import { DbError } from "./errors.ts";
import { TimeZone } from "./time-zone.ts";

const utc = TimeZone.get("UTC");

const dash = 45;
const dot = 46;
const colon = 58;
const zero = 48;

function isDigit(byte: number): boolean {
	return byte >= 48 && byte <= 57;
}

// ---- writing ----

/** The digits of 0 to 99, two for each number. */
const pairs = new Uint8Array(200);
for (let i = 0; i < 100; i++) {
	pairs[2 * i] = zero + Math.floor(i / 10);
	pairs[2 * i + 1] = zero + (i % 10);
}

/** Writes a number below 100 with two digits. */
export function putPair(bytes: Uint8Array, at: number, value: number): void {
	bytes[at] = pairs[2 * value]!;
	bytes[at + 1] = pairs[2 * value + 1]!;
}

function putDate(bytes: Uint8Array, at: number, index: number): void {
	const year = yearOf[index]!;
	const century = (year / 100) | 0;
	putPair(bytes, at, century);
	putPair(bytes, at + 2, year - century * 100);
	bytes[at + 4] = dash;
	putPair(bytes, at + 5, monthOf[index]!);
	bytes[at + 7] = dash;
	putPair(bytes, at + 8, dayOfMonthOf[index]!);
}

/** Writes the day with a day number (days since 1970-01-01) as `YYYY-MM-DD`. */
export function writeDateText(output: ByteWriter, day: number): void {
	output.reserve(10);
	putDate(output.bytes, output.length, dayIndex(day));
	output.length += 10;
}

function putTime(bytes: Uint8Array, at: number, hour: number, minute: number, second: number): void {
	putPair(bytes, at, hour);
	bytes[at + 2] = colon;
	putPair(bytes, at + 3, minute);
	bytes[at + 5] = colon;
	putPair(bytes, at + 6, second);
}

/** What the clock of a time zone shows at times before 1900 and after 2299: the first or the last day, and odd hours. */
function putOutside(bytes: Uint8Array, at: number, time: bigint, zone: TimeZone): void {
	const index = zone.dayAt(Number(time));
	const passed = time - BigInt(zone.dayStart(index));
	putDate(bytes, at, index);
	if (passed < 0n) putTime(bytes, at + 11, 0, 0, 0);
	else putTime(bytes, at + 11, Math.min(Number((passed / 3600n) % 256n), 23), Number((passed / 60n) % 60n), Number(passed % 60n));
}

/** Writes seconds since 1970 as `YYYY-MM-DD hh:mm:ss`. `between` is the byte between the date and the time. */
export function writeDateTimeText(output: ByteWriter, time: number, zone: TimeZone, between = 32): void {
	output.reserve(19);
	const { bytes, length } = output;
	if ((time >= zone.from && time < zone.until) || zone.seek(time)) {
		const clock = time + zone.offset;
		const day = Math.floor(clock / secondsPerDay);
		// Whole numbers of 32 bits are divided faster than others.
		const rest = (clock - day * secondsPerDay) | 0;
		const minutes = (rest / 60) | 0;
		const hours = (minutes / 60) | 0;
		putDate(bytes, length, day + epochIndex);
		putTime(bytes, length + 11, hours, minutes - hours * 60, rest - minutes * 60);
	} else putOutside(bytes, length, BigInt(time), zone);
	bytes[length + 10] = between;
	output.length = length + 19;
}

/** Writes seconds since 1970 as `YYYY-MM-DDThh:mm:ssZ` in UTC. */
export function writeDateTimeIso(output: ByteWriter, time: number): void {
	writeDateTimeText(output, time, utc, 84);
	output.u8(90);
}

/** Powers of ten up to that of the largest scale. */
export const ticksPerSecond = [1, 10, 100, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9] as const;
const bigTicksPerSecond = ticksPerSecond.map(BigInt);

/** A `datetime64` taken apart: whole seconds, rounded down, and the ticks that are left, which are never negative. */
export class SplitTicks {
	seconds = 0;
	ticks = 0;
	/** False if the seconds have more digits than a JavaScript number holds. */
	exact = true;

	/** Splits a value given by its low and its high 32 bits. */
	set(low: number, high: number, scale: number): void {
		const perSecond = ticksPerSecond[scale]!;
		const value = high * 0x1_0000_0000 + (low >>> 0);
		this.exact = true;
		if (value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER) {
			this.seconds = Math.floor(value / perSecond);
			this.ticks = value - this.seconds * perSecond;
			return;
		}
		if (scale < 4) {
			const big = (BigInt(high) << 32n) | BigInt(low >>> 0);
			const perSecond = bigTicksPerSecond[scale]!;
			let ticks = big % perSecond;
			if (ticks < 0n) ticks += perSecond;
			this.ticks = Number(ticks);
			this.seconds = Number((big - ticks) / perSecond);
			this.exact = Number.isSafeInteger(this.seconds);
			return;
		}
		// The quotient is off by one at most, and the low 32 bits are enough to tell the rest.
		let seconds = Math.floor(value / perSecond);
		let ticks = (low - Math.imul(seconds, perSecond)) >>> 0;
		if (ticks >= 3e9) ticks -= 0x1_0000_0000;
		while (ticks < 0) {
			ticks += perSecond;
			seconds--;
		}
		while (ticks >= perSecond) {
			ticks -= perSecond;
			seconds++;
		}
		this.seconds = seconds;
		this.ticks = ticks;
	}
}

const split = new SplitTicks();
const bigCell = new BigInt64Array(1);
const wordCells = new Int32Array(bigCell.buffer);

function putFraction(output: ByteWriter, ticks: number, scale: number): void {
	if (scale === 0) return;
	output.reserve(scale + 1);
	const { bytes, length } = output;
	bytes[length] = dot;
	let rest = ticks | 0;
	for (let i = scale; i > 0; i--) {
		const next = (rest / 10) | 0;
		bytes[length + i] = zero + rest - next * 10;
		rest = next;
	}
	output.length = length + scale + 1;
}

/** Writes a `datetime64`, given by the low and high 32 bits of its ticks, as `YYYY-MM-DD hh:mm:ss.fff`. */
export function writeDateTime64Words(output: ByteWriter, low: number, high: number, scale: number, zone: TimeZone, between = 32): void {
	const value = high * 0x1_0000_0000 + (low >>> 0);
	if (value >= 0 && value <= Number.MAX_SAFE_INTEGER) {
		const perSecond = ticksPerSecond[scale]!;
		const seconds = Math.floor(value / perSecond);
		writeDateTimeText(output, seconds, zone, between);
		putFraction(output, value - seconds * perSecond, scale);
		return;
	}
	split.set(low, high, scale);
	if (split.exact) writeDateTimeText(output, split.seconds, zone, between);
	else {
		output.reserve(19);
		const time = ((BigInt(high) << 32n) | BigInt(low >>> 0)) - BigInt(split.ticks);
		putOutside(output.bytes, output.length, time / bigTicksPerSecond[scale]!, zone);
		output.bytes[output.length + 10] = between;
		output.length += 19;
	}
	putFraction(output, split.ticks, scale);
}

export function writeDateTime64Text(output: ByteWriter, ticks: bigint, scale: number, zone: TimeZone): void {
	bigCell[0] = ticks;
	writeDateTime64Words(output, wordCells[0]!, wordCells[1]!, scale, zone);
}

/** Writes a `datetime64` as `YYYY-MM-DDThh:mm:ss.fffZ` in UTC. */
export function writeDateTime64Iso(output: ByteWriter, ticks: bigint, scale: number): void {
	bigCell[0] = ticks;
	writeDateTime64Words(output, wordCells[0]!, wordCells[1]!, scale, utc, 84);
	output.u8(90);
}

/** Writes a `datetime64` as seconds since 1970 with a fraction. */
export function writeDateTime64Unix(output: ByteWriter, ticks: bigint, scale: number): void {
	const perSecond = bigTicksPerSecond[scale]!;
	const whole = ticks / perSecond;
	let rest = Number(ticks % perSecond);
	output.text(String(whole));
	if (rest >= 0 || whole !== 0n) {
		putFraction(output, Math.abs(rest), scale);
		return;
	}
	// Between -1 and 0 Proton counts the digits down from "0".
	const text = new Uint8Array(scale + 1).fill(zero);
	text[0] = dot;
	for (let i = scale; i > 0 && rest !== 0; i--) {
		text[i]! += rest % 10;
		rest = Math.trunc(rest / 10);
	}
	output.append(text);
}

const weekDays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A time as in HTTP headers: `Tue, 03 Dec 2019 00:11:50 GMT`. */
export function httpDate(time: number): string {
	const index = utc.dayAt(time);
	const two = (value: number) => String(value).padStart(2, "0");
	const clock = `${two(Math.floor(time / 3600) % 24)}:${two(Math.floor(time / 60) % 60)}:${two(time % 60)}`;
	return `${weekDays[index % 7]}, ${two(dayOfMonthOf[index]!)} ${shortMonths[monthOf[index]! - 1]} ${yearOf[index]} ${clock} GMT`;
}

// ---- reading dates ----

/** True if a byte may stand between the parts of a date. Everything may if no list is given. */
function isAllowed(byte: number, delimiters: string | undefined): boolean {
	return delimiters === undefined || delimiters.includes(String.fromCharCode(byte));
}

let year = 0;
let month = 0;
let day = 0;

/**
 * Reads `YYYY-MM-DD`, `YYYY-M-D` with any delimiters, or `YYYYMMDD` into {@link year}, {@link month} and {@link day}.
 * Gives the text of the error if it is something else.
 */
function readDateParts(input: ByteReader, delimiters: string | undefined): string | undefined {
	const { bytes, position, end } = input;
	const long = position + 10 <= end;
	const error = () => (long ? `Cannot parse date here: ${input.text(10)}` : "Cannot parse date: value is too short");
	// Beyond the end there is nothing, which is no digit.
	const at = (offset: number) => (position + offset < end ? bytes[position + offset]! : -1);
	const digit = (offset: number) => at(offset) - zero;

	if (!isDigit(at(0)) || !isDigit(at(1)) || !isDigit(at(2)) || !isDigit(at(3))) return error();
	const newYear = digit(0) * 1000 + digit(1) * 100 + digit(2) * 10 + digit(3);
	let newMonth: number;
	let newDay: number;
	let next: number;
	if (isDigit(at(4))) {
		if (!isDigit(at(5)) || !isDigit(at(6)) || !isDigit(at(7))) return error();
		newMonth = digit(4) * 10 + digit(5);
		newDay = digit(6) * 10 + digit(7);
		next = 8;
	} else {
		if (at(4) < 0 || !isAllowed(at(4), delimiters) || !isDigit(at(5))) return error();
		newMonth = digit(5);
		next = 6;
		if (isDigit(at(6))) newMonth = newMonth * 10 + digit(next++);
		if (at(next) < 0 || isDigit(at(next)) || !isDigit(at(next + 1)) || !isAllowed(at(next), delimiters)) return error();
		newDay = digit(next + 1);
		next += 2;
		if (isDigit(at(next))) newDay = newDay * 10 + digit(next++);
	}
	year = newYear;
	month = newMonth;
	day = newDay;
	input.position = position + next;
	return undefined;
}

function isDateInCalendar(): boolean {
	return year >= minYear && month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

/** The day number for `date`: from 0 to 65535, and 0 if there is no such date. */
function toDate(): number {
	if (!isDateInCalendar()) return 0;
	return Math.min(Math.max(indexOfDate(year, month, day) - epochIndex, 0), 0xffff);
}

/** The day number for `date32`, which is that of 1900-01-01 if there is no such date. */
function toDate32(): number {
	return isDateInCalendar() ? indexOfDate(year, month, day) - epochIndex : -epochIndex;
}

/** Throws the error. Short texts are read up to where they stop being a date, which can be seen in messages. */
function failDate(input: ByteReader, error: string): never {
	if (input.remaining < 10) input.position += /^(\d{4}(\d{1,4}|\D(\d{1,2}\D?)?)?|\d{0,3})/.exec(input.text(input.remaining))![0].length;
	throw new DbError("CANNOT_PARSE_DATE", error);
}

/** Reads a day number for `date`. */
export function readDateText(input: ByteReader): number {
	const error = readDateParts(input, undefined);
	if (error !== undefined) failDate(input, error);
	return toDate();
}

/** Like {@link readDateText}, but gives undefined where that throws. `delimiters` are the characters that may stand between the parts. */
export function tryReadDateText(input: ByteReader, delimiters?: string): number | undefined {
	return readDateParts(input, delimiters) === undefined ? toDate() : undefined;
}

/** Reads a day number for `date32`. */
export function readDate32Text(input: ByteReader): number {
	const error = readDateParts(input, undefined);
	if (error !== undefined) failDate(input, error);
	return toDate32();
}

export function tryReadDate32Text(input: ByteReader, delimiters?: string): number | undefined {
	return readDateParts(input, delimiters) === undefined ? toDate32() : undefined;
}

// ---- reading times ----

interface TimeOptions {
	/** Throw errors. If not, digits are checked more strictly. */
	readonly throws: boolean;
	/** For `datetime64`, which may be negative and short. */
	readonly ticks: boolean;
	readonly dateDelimiters?: string | undefined;
	readonly timeDelimiters?: string | undefined;
}

/** Seconds that were read. After a failure too, because a fraction may follow what is not a time. */
let whole: number | bigint = 0;

/** The value of digits, as a bigint if a number cannot hold it. */
function integerAt(bytes: Uint8Array, start: number, end: number): number | bigint {
	let value = 0;
	for (let i = start; i < end; i++) value = value * 10 + bytes[i]! - zero;
	if (value <= Number.MAX_SAFE_INTEGER) return value;
	let big = 0n;
	for (let i = start; i < end; i++) big = big * 10n + BigInt(bytes[i]! - zero);
	return BigInt.asIntN(64, big);
}

/** A byte as C++ sees it: a signed number, less "0". Text that is not checked gives such digits. */
function looseDigit(byte: number): number {
	return (byte > 127 ? byte - 256 : byte) - zero;
}

function loosePair(bytes: Uint8Array, at: number): number {
	return (looseDigit(bytes[at]!) * 10 + looseDigit(bytes[at + 1]!)) & 0xff;
}

function looseYear(bytes: Uint8Array, at: number): number {
	const value = looseDigit(bytes[at]!) * 1000 + looseDigit(bytes[at + 1]!) * 100 + looseDigit(bytes[at + 2]!) * 10;
	return (value + looseDigit(bytes[at + 3]!)) & 0xffff;
}

/** Checks `dd?dd?dd` and the like: digits in pairs after `start`, with a delimiter after each but the last. */
function hasPairs(bytes: Uint8Array, start: number, count: number, delimiters: string | undefined): boolean {
	for (let i = 0; i < count; i++) {
		const at = start + 3 * i;
		if (!isDigit(bytes[at]!) || !isDigit(bytes[at + 1]!)) return false;
		if (i < count - 1 && !isAllowed(bytes[at + 2]!, delimiters)) return false;
	}
	return true;
}

/** Checks `YYYY?MM?DD`. */
function hasDate(bytes: Uint8Array, start: number, delimiters: string | undefined): boolean {
	return isDigit(bytes[start]!) && isDigit(bytes[start + 1]!) && hasPairs(bytes, start + 2, 3, delimiters);
}

function setTime(bytes: Uint8Array, date: number, clock: number, zone: TimeZone): void {
	const year = looseYear(bytes, date);
	const hour = clock < 0 ? 0 : loosePair(bytes, clock);
	const minute = clock < 0 ? 0 : loosePair(bytes, clock + 3);
	const second = clock < 0 ? 0 : loosePair(bytes, clock + 6);
	whole = year === 0 ? 0 : zone.makeTime(year, loosePair(bytes, date + 5), loosePair(bytes, date + 8), hour, minute, second);
}

/** Reads a time into {@link whole}. Returns false on failure if errors are not to be thrown. */
function readTime(input: ByteReader, zone: TimeZone, options: TimeOptions): boolean {
	const { bytes, position, end } = input;
	const { throws, ticks } = options;
	const fail = (message: string): false => {
		if (throws) throw new DbError("CANNOT_PARSE_DATETIME", message);
		return false;
	};
	if (!ticks && position < end && !isDigit(bytes[position]!)) return fail("Cannot parse datetime");

	if (position + 19 <= end) {
		if (isDigit(bytes[position + 4]!)) return readInteger(input, throws);
		if (!throws && !hasDate(bytes, position, options.dateDelimiters)) return false;
		const after = bytes[position + 10];
		const hasClock = after === 32 || after === 84;
		if (hasClock && !throws && !hasPairs(bytes, position + 11, 3, options.timeDelimiters)) return false;
		setTime(bytes, position, hasClock ? position + 11 : -1, zone);
		input.position = position + (hasClock ? 19 : 10);
		return true;
	}

	// There may be a date, a date with a time, or a number, which has to have five digits unless it has a sign or a fraction.
	let negative = false;
	if (input.peek() === dash) {
		if (!ticks) return fail("Cannot parse DateTime");
		negative = true;
		input.position++;
	}
	const start = input.position;
	while (input.position < end && input.position < start + 19 && isDigit(bytes[input.position]!)) input.position++;
	const digits = input.position - start;

	if (!negative && digits === 4 && input.position < end) {
		if (start + 10 > end) {
			input.position = end;
			return fail(`Cannot parse DateTime ${textOf(bytes, start, end)}`);
		}
		input.position = start + 10;
		if (!throws && !hasDate(bytes, start, options.dateDelimiters)) return false;
		let clock = -1;
		if (input.peek() === 32 || input.peek() === 84) {
			clock = start + 11;
			if (clock + 8 > end) {
				input.position = end;
				return fail(`Cannot parse time component of DateTime ${textOf(bytes, clock, end)}`);
			}
			input.position = clock + 8;
			if (!throws && !hasPairs(bytes, clock, 3, options.timeDelimiters)) return false;
		}
		setTime(bytes, start, clock, zone);
		return true;
	}

	const short = digits <= 4;
	whole = short && !ticks ? 0 : integerAt(bytes, start, input.position);
	if (negative) whole = -whole;
	return short && !negative ? fail("Cannot parse DateTime") : true;
}

function textOf(bytes: Uint8Array, start: number, end: number): string {
	let text = "";
	for (let i = start; i < end; i++) text += String.fromCharCode(bytes[i]!);
	return text;
}

const maxInt64 = 0x7fff_ffff_ffff_ffffn;

/** Reads an integer of 64 bits into {@link whole}. If it is too large, reading stops at the digit that is too much. */
function readInteger(input: ByteReader, throws: boolean): boolean {
	const { bytes, end } = input;
	const fail = (message: string): false => {
		if (throws) throw new DbError("CANNOT_PARSE_NUMBER", message);
		return false;
	};
	let sign = 0;
	for (; input.position < end; input.position++) {
		const byte = bytes[input.position]!;
		if (byte !== dash && byte !== 43) break;
		if (sign !== 0) return fail("Cannot parse number with multiple sign (+/-) characters");
		sign = byte === dash ? -1 : 1;
	}
	const start = input.position;
	let big = 0n;
	const limit = sign < 0 ? maxInt64 + 1n : maxInt64;
	for (; input.position < end && isDigit(bytes[input.position]!); input.position++) {
		if (input.position - start < 15) continue;
		if (input.position - start === 15) big = BigInt(integerAt(bytes, start, input.position));
		const next = big * 10n + BigInt(bytes[input.position]! - zero);
		if (next > limit) return throws;
		big = next;
	}
	if (input.position === start)
		return sign === 0 ? true : fail("Cannot parse number with a sign character but without any numeric character");
	const value = input.position - start > 15 ? big : integerAt(bytes, start, input.position);
	whole = sign < 0 ? -value : value;
	return true;
}

/**
 * Seconds as a number. Of those that do not fit one, the size and the low 32 bits are what counts, since conversions to `datetime` either
 * take the nearest value or cut the number.
 */
function secondsOf(value: number | bigint): number {
	if (typeof value === "number") return value;
	return value < 0n ? -(2 ** 40) : 2 ** 40 + Number(BigInt.asUintN(32, value));
}

const throwing: TimeOptions = { throws: true, ticks: false };
const trying: TimeOptions = { throws: false, ticks: false };
const throwingTicks: TimeOptions = { throws: true, ticks: true };
const tryingTicks: TimeOptions = { throws: false, ticks: true };

/** Reads `YYYY-MM-DD hh:mm:ss`, `YYYY-MM-DD` or a unix timestamp. Gives seconds since 1970, which need not fit a `datetime`. */
export function readDateTimeText(input: ByteReader, zone: TimeZone): number {
	whole = 0;
	readTime(input, zone, throwing);
	return secondsOf(whole);
}

/** Like {@link readDateTimeText}, but gives undefined where that throws, and where digits are missing. */
export function tryReadDateTimeText(
	input: ByteReader,
	zone: TimeZone,
	dateDelimiters?: string,
	timeDelimiters?: string,
): number | undefined {
	whole = 0;
	const options = dateDelimiters === undefined && timeDelimiters === undefined ? trying : { ...trying, dateDelimiters, timeDelimiters };
	return readTime(input, zone, options) ? secondsOf(whole) : undefined;
}

/** Seconds and a fraction as ticks, or undefined if that is more than 64 bits. The sign of the seconds holds for the fraction. */
function toTicks(seconds: number | bigint, fraction: number, scale: number): bigint | undefined {
	if (typeof seconds === "number") {
		const ticks = seconds * ticksPerSecond[scale]!;
		if (Math.abs(ticks) < 2 ** 52) return BigInt(seconds < 0 ? ticks - fraction : ticks + fraction);
	}
	const perSecond = bigTicksPerSecond[scale]!;
	const big = BigInt(seconds) * perSecond;
	if (BigInt.asIntN(64, big) !== big) return undefined;
	const rest = BigInt(fraction) % perSecond;
	const value = big < 0n ? big - rest : big + rest;
	return BigInt.asIntN(64, value) === value ? value : undefined;
}

function readTicks(input: ByteReader, scale: number, zone: TimeZone, options: TimeOptions): bigint | undefined {
	whole = 0;
	const { bytes, end } = input;
	const negative = input.peek() === dash;
	if (!input.atEnd) {
		if (options.throws) {
			try {
				readTime(input, zone, options);
			} catch (error) {
				if (input.peek() !== dot) throw error;
			}
		} else if (!readTime(input, zone, options) && input.peek() !== dot) return undefined;
	}

	let seconds = whole as number | bigint;
	let fraction = 0;
	let flip = false;
	const perSecond = ticksPerSecond[scale]!;
	if (input.peek() === dot) {
		input.position++;
		for (let i = 0; i < scale; i++) {
			fraction *= 10;
			if (input.position < end && isDigit(bytes[input.position]!)) fraction += bytes[input.position++]! - zero;
		}
		while (input.position < end && isDigit(bytes[input.position]!)) input.position++;
		// The fraction of a time before 1970 counts from the second before.
		if (!negative && seconds < 0 && fraction !== 0) {
			seconds = Number(seconds) + 1;
			fraction = perSecond - fraction;
			flip = seconds === 0;
		}
	} else if (seconds >= 10413792000) {
		// From the year 2300 on, the number is one of ticks.
		const ticks = BigInt(seconds);
		fraction = Number(ticks % BigInt(perSecond));
		seconds = ticks / BigInt(perSecond);
	}
	const ticks = toTicks(seconds, fraction, scale);
	if (ticks === undefined) {
		if (options.throws) throw new DbError("DECIMAL_OVERFLOW", "Decimal math overflow");
		return undefined;
	}
	return flip ? -ticks : ticks;
}

/** Reads a time with a fraction, or a unix timestamp in seconds or in ticks. Gives ticks. */
export function readDateTime64Text(input: ByteReader, scale: number, zone: TimeZone): bigint {
	return readTicks(input, scale, zone, throwingTicks)!;
}

export function tryReadDateTime64Text(
	input: ByteReader,
	scale: number,
	zone: TimeZone,
	dateDelimiters?: string,
	timeDelimiters?: string,
): bigint | undefined {
	const plain = dateDelimiters === undefined && timeDelimiters === undefined;
	return readTicks(input, scale, zone, plain ? tryingTicks : { ...tryingTicks, dateDelimiters, timeDelimiters });
}
