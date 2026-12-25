/** Formats for dates and times, cut into pieces that write one part each. */

import type { ColumnVector } from "../../columns/index.ts";
import { putPair, SplitTicks } from "../../common/date-text.ts";
import { dayOfMonthOf, dayOfWeek, dayOfYear, isoWeek, isoYear, monthOf, quarterOf, yearOf } from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import type { TimeZone } from "../../common/time-zone.ts";
import { isDateTime64 } from "../../types/index.ts";
import type { Argument } from "../function.ts";
import { hoursOf, minutesOf, needsTime, notBefore1970, offsetsOf, secondsOfMinute } from "./extract.ts";
import { dayIndexesOf, isDay, type Seconds, secondsOf } from "./moments.ts";
import { monthNames, weekdayNames } from "./names.ts";

/** The dates or times to write, and what can be read off them. */
export class Moments {
	readonly moment: Argument;
	readonly zone: TimeZone;
	/** Digits after the point of a second. */
	readonly scale: number;
	#indexes: Int32Array | undefined;
	#times: Seconds | undefined;

	constructor(moment: Argument, zone: TimeZone) {
		this.moment = moment;
		this.zone = zone;
		this.scale = isDateTime64(moment.type) ? moment.type.scale : 0;
	}

	/** Index of the day of each row. */
	get indexes(): Int32Array {
		return (this.#indexes ??= dayIndexesOf(this.moment, this.zone));
	}

	/** The same, but without days before 1970 for the type `datetime`. */
	get indexesSince1970(): Int32Array {
		return notBefore1970(this.moment.type, this.indexes.slice());
	}

	get times(): Seconds {
		if (isDay(this.moment.type)) needsTime("timezone_offset");
		return (this.#times ??= secondsOf(this.moment));
	}

	/** Parts of a second of each row, as a whole number. */
	get ticks(): Int32Array | undefined {
		if (this.scale === 0) return undefined;
		const { words } = this.moment.column.full() as ColumnVector;
		const ticks = new Int32Array(words.length / 2);
		const split = new SplitTicks();
		for (let row = 0; row < ticks.length; row++) {
			split.set(words[2 * row]!, words[2 * row + 1]!, this.scale);
			ticks[row] = split.ticks;
		}
		return ticks;
	}
}

/** Writes one part of a row and gives the position after it. */
export type Write = (chars: Uint8Array, at: number, row: number) => number;

export interface Piece {
	/** The most bytes that the piece takes. */
	readonly width: (scale: number) => number;
	readonly bind: (moments: Moments) => Write;
	/** The text is the same for all times of a day. */
	readonly byDay?: boolean;
}

const zero = 48;

const bytesOf = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));

function put(chars: Uint8Array, at: number, bytes: Uint8Array): number {
	for (let i = 0; i < bytes.length; i++) chars[at + i] = bytes[i]!;
	return at + bytes.length;
}

function literal(text: string): Piece {
	const bytes = bytesOf(text);
	return { width: () => bytes.length, bind: () => (chars, at) => put(chars, at, bytes), byDay: true };
}

/** Writes the digits of a number with zeros in front. */
function putDigits(chars: Uint8Array, at: number, value: number, digits: number): number {
	let rest = value;
	for (let i = digits - 1; i >= 0; i--) {
		chars[at + i] = zero + (rest % 10);
		rest = (rest / 10) | 0;
	}
	return at + digits;
}

/** A number that belongs to the day, given by its index. */
function dayPart(digits: number, compute: (index: number) => number, since1970 = false): Piece {
	return {
		width: () => digits,
		bind(moments) {
			const indexes = since1970 ? moments.indexesSince1970 : moments.indexes;
			return (chars, at, row) => putDigits(chars, at, compute(indexes[row]!), digits);
		},
		byDay: true,
	};
}

/** One of some names, chosen by the day. */
function namePart(names: readonly string[], choose: (index: number) => number): Piece {
	const texts = names.map(bytesOf);
	const width = Math.max(...names.map((name) => name.length));
	return {
		width: () => width,
		bind(moments) {
			const { indexes } = moments;
			return (chars, at, row) => put(chars, at, texts[choose(indexes[row]!)]!);
		},
		byDay: true,
	};
}

const monthPart = (names: readonly string[]) => namePart(names, (index) => monthOf[index]! - 1);
const weekdayPart = (names: readonly string[]) => namePart(names, (index) => dayOfWeek(index) - 1);
const shorten = (names: readonly string[]) => names.map((name) => name.slice(0, 3));

interface ClockPart {
	/** The unit of time that the part is made of. */
	readonly read: (times: Seconds, zone: TimeZone) => Uint8Array | Int32Array;
	readonly compute: (value: number) => number;
	/** The number for dates, which have no time. */
	readonly ofDay: number;
}

const hour = (compute: (hour: number) => number, ofDay = 0): ClockPart => ({ read: hoursOf, compute, ofDay });
const same = (value: number) => value;
const minuteOfHour: ClockPart = { read: minutesOf, compute: same, ofDay: 0 };
const secondOfMinute: ClockPart = { read: secondsOfMinute, compute: same, ofDay: 0 };

/** A part that dates do not have: for them there is a text that stays the same. */
function clockPiece(width: number, ofDay: string, bind: (moments: Moments) => Write): Piece {
	const constant = literal(ofDay);
	return { width: () => width, bind: (moments) => (isDay(moments.moment.type) ? constant : { bind }).bind(moments) };
}

const twoDigits = ({ read, compute, ofDay }: ClockPart): Piece =>
	clockPiece(2, String(ofDay).padStart(2, "0"), ({ times, zone }) => {
		const values = read(times, zone);
		return (chars, at, row) => {
			putPair(chars, at, compute(values[row]!));
			return at + 2;
		};
	});

const halfOfDay = clockPiece(2, "AM", ({ times, zone }) => {
	const hours = hoursOf(times, zone);
	return (chars, at, row) => {
		chars[at] = hours[row]! >= 12 ? 80 : 65;
		chars[at + 1] = 77;
		return at + 2;
	};
});

/** The part of a second with as many digits as the type has. */
const fraction: Piece = {
	width: (scale) => Math.max(scale, 1),
	bind({ ticks, scale }) {
		if (!ticks) return literal("0").bind(undefined as never);
		return (chars, at, row) => putDigits(chars, at, ticks[row]!, scale);
	},
};

/** The difference from UTC as `+hhmm`. */
const offset: Piece = {
	width: () => 5,
	bind(moments) {
		if (isDay(moments.moment.type)) return () => needsTime("timezone_offset");
		const offsets = offsetsOf(moments.times, moments.zone);
		return (chars, at, row) => {
			const seconds = Math.abs(offsets[row]!);
			chars[at] = offsets[row]! < 0 ? 45 : 43;
			putPair(chars, at + 1, Math.trunc(seconds / 3600));
			putPair(chars, at + 3, Math.trunc((seconds % 3600) / 60));
			return at + 5;
		};
	},
};

const dayOfMonthWithSpace: Piece = {
	width: () => 2,
	bind({ indexes }) {
		return (chars, at, row) => {
			const day = dayOfMonthOf[indexes[row]!]!;
			putPair(chars, at, day);
			if (day < 10) chars[at] = 32;
			return at + 2;
		};
	},
	byDay: true,
};

const sundayAsZero = (index: number) => dayOfWeek(index) % 7;
const twelveHours = (hour: number) => ((hour + 11) % 12) + 1;

const mysqlPieces: Record<string, Piece> = {
	a: weekdayPart(shorten(weekdayNames)),
	b: monthPart(shorten(monthNames)),
	C: dayPart(2, (index) => Math.trunc(yearOf[index]! / 100)),
	d: dayPart(2, (index) => dayOfMonthOf[index]!),
	e: dayOfMonthWithSpace,
	f: fraction,
	g: dayPart(2, (index) => isoYear(index) % 100, true),
	G: dayPart(4, isoYear, true),
	h: twoDigits(hour(twelveHours, 12)),
	H: twoDigits(hour(same)),
	i: twoDigits(minuteOfHour),
	j: dayPart(3, dayOfYear),
	m: dayPart(2, (index) => monthOf[index]!),
	p: halfOfDay,
	Q: dayPart(1, quarterOf),
	S: twoDigits(secondOfMinute),
	u: dayPart(1, dayOfWeek),
	V: dayPart(2, isoWeek, true),
	w: dayPart(1, sundayAsZero),
	W: weekdayPart(weekdayNames),
	y: dayPart(2, (index) => yearOf[index]! % 100),
	Y: dayPart(4, (index) => yearOf[index]!),
	z: offset,
};
const fullMonth = monthPart(monthNames);

/** Letters that stand for other formats. */
const mysqlShorthands: Record<string, string> = {
	c: "%m",
	D: "%m/%d/%y",
	F: "%Y-%m-%d",
	I: "%h",
	k: "%H",
	l: "%h",
	n: "\n",
	r: "%h:%i %p",
	R: "%H:%i",
	s: "%S",
	t: "\t",
	T: "%H:%i:%S",
};

export function unsupported(what: string): never {
	throw new DbError("NOT_IMPLEMENTED", `format is not supported for ${what}`);
}

const mysqlUnsupported: Record<string, string> = {
	U: "WEEK (Sun-Sat)",
	v: "WEEK (Mon-Sun)",
	x: "YEAR for week (Mon-Sun)",
	X: "YEAR for week (Sun-Sat)",
};

function lastIsPercent(): never {
	throw new DbError("BAD_ARGUMENTS", "'%' must not be the last character in the format string, use '%%' instead");
}

/** The pieces of a format of MySQL, such as `%Y-%m-%d`. `%M` is the name of the month or the minute. */
export function mysqlFormat(format: string, monthIsName: boolean, functionName: string): Piece[] {
	// A lonely % at the end is found first, unless there is a part before it whose length varies.
	for (let i = format.indexOf("%"); i >= 0; i = format.indexOf("%", i + 2)) {
		const letter = format[i + 1];
		if (letter === undefined) lastIsPercent();
		if (letter === "W" || (letter === "M" && monthIsName)) break;
	}
	const pieces: Piece[] = [];
	let text = "";
	const add = (rest: string) => {
		for (let i = 0; i < rest.length; i++) {
			if (rest[i] !== "%") {
				text += rest[i];
				continue;
			}
			const letter = rest[++i];
			if (letter === undefined) lastIsPercent();
			if (letter === "%") text += "%";
			else if (Object.hasOwn(mysqlShorthands, letter)) add(mysqlShorthands[letter]!);
			else {
				const piece =
					letter === "M" ? (monthIsName ? fullMonth : mysqlPieces.i) : Object.hasOwn(mysqlPieces, letter) && mysqlPieces[letter];
				if (!piece) {
					if (Object.hasOwn(mysqlUnsupported, letter)) unsupported(mysqlUnsupported[letter]!);
					throw new DbError(
						"BAD_ARGUMENTS",
						`Incorrect syntax '${format}', symbol is not supported '${letter}' for function ${functionName}`,
					);
				}
				if (text) pieces.push(literal(text));
				text = "";
				pieces.push(piece);
			}
		}
	};
	add(format);
	if (text) pieces.push(literal(text));
	return pieces;
}

/** Writes a number with at least so many digits. As in Proton, a number with three digits loses a 0 at its end. */
function putPadded(chars: Uint8Array, at: number, value: number, least: number): number {
	const digits = value === 0 ? 0 : value < 10 ? 1 : value < 100 ? 2 : value < 1000 ? 3 : 4;
	const end = putDigits(chars, at, value, Math.max(digits, least));
	return digits === 3 && value % 10 === 0 ? end - 1 : end;
}

const paddedDay =
	(compute: (index: number) => number) =>
	(least: number): Piece => ({
		width: () => Math.max(least, 4),
		bind({ indexes }) {
			return (chars, at, row) => putPadded(chars, at, compute(indexes[row]!), least);
		},
	});

const paddedClock =
	({ read, compute, ofDay }: ClockPart) =>
	(least: number): Piece =>
		clockPiece(Math.max(least, 2), String(ofDay).padStart(least, "0"), ({ times, zone }) => {
			const values = read(times, zone);
			return (chars, at, row) => putPadded(chars, at, compute(values[row]!), least);
		});

const yearPart = (least: number) => paddedDay((index) => (least === 2 ? yearOf[index]! % 100 : yearOf[index]!))(least);

/** The first digits of a second. Proton takes them from the number without the zeros before it, and leaves places empty. */
const jodaFraction = (count: number): Piece => {
	const digits = Math.min(count, 9);
	return {
		width: () => digits,
		bind({ ticks, scale }) {
			return (chars, at, row) => {
				const value = ticks ? ticks[row]! : 0;
				const text = value === 0 ? "".padEnd(digits, "0") : String(value) + "".padEnd(digits - scale, "0");
				for (let i = 0; i < digits; i++) chars[at + i] = i < text.length ? text.charCodeAt(i) : 0;
				return at + digits;
			};
		},
	};
};

const zoneNamePart: Piece = {
	width: () => 64,
	bind({ zone }) {
		const name = bytesOf(zone.name);
		return (chars, at) => put(chars, at, name);
	},
};

/** Pieces by letter; `count` is how many times the letter is repeated. */
const jodaPieces: Record<string, (count: number) => Piece> = {
	G: (count) => literal(count <= 3 ? "AD" : "Anno Domini"),
	C: paddedDay((index) => Math.trunc(yearOf[index]! / 100)),
	Y: yearPart,
	y: yearPart,
	x: paddedDay(isoYear),
	w: paddedDay(isoWeek),
	e: paddedDay(dayOfWeek),
	E: (count) => weekdayPart(count <= 3 ? shorten(weekdayNames) : weekdayNames),
	D: paddedDay(dayOfYear),
	M: (count) => (count <= 2 ? paddedDay((index) => monthOf[index]!)(count) : monthPart(count === 3 ? shorten(monthNames) : monthNames)),
	d: paddedDay((index) => dayOfMonthOf[index]!),
	a: () => halfOfDay,
	K: paddedClock(hour((hour) => hour % 12)),
	h: paddedClock(hour(twelveHours, 12)),
	H: paddedClock(hour(same)),
	k: paddedClock(hour((hour) => ((hour + 23) % 24) + 1, 24)),
	m: paddedClock(minuteOfHour),
	s: paddedClock(secondOfMinute),
	S: jodaFraction,
	z(count) {
		if (count <= 3) throw new DbError("NOT_IMPLEMENTED", "Short name time zone is not yet supported");
		return zoneNamePart;
	},
	Z: () => unsupported("TIMEZONE_OFFSET_ID"),
};

/** A part of a Joda format: a text, or a letter that is repeated. */
export type JodaToken = { readonly text: string; readonly quoted: boolean } | { readonly letter: string; readonly count: number };

/** Cuts a format like `yyyy-MM-dd 'at' HH:mm` into tokens. Two quotes are one quote. */
export function* jodaTokens(format: string): Generator<JodaToken> {
	for (let i = 0; i < format.length; ) {
		const char = format[i]!;
		if (char === "'" && format[i + 1] === "'") {
			yield { text: "'", quoted: true };
			i += 2;
		} else if (char === "'") {
			const quoted = /^(?:[^']|'')*(?=')/s.exec(format.slice(i + 1));
			if (!quoted) throw new DbError("BAD_ARGUMENTS", "No closing single quote for literal");
			yield { text: quoted[0].replaceAll("''", "'"), quoted: true };
			i += quoted[0].length + 2;
		} else {
			let end = i + 1;
			while (format[end] === char) end++;
			yield /[a-z]/i.test(char) ? { letter: char, count: end - i } : { text: format.slice(i, end), quoted: false };
			i = end;
		}
	}
}

/** The pieces of a format of Joda, such as `yyyy-MM-dd`. */
export function jodaFormat(format: string): Piece[] {
	return Array.from(jodaTokens(format), (token) => {
		if ("text" in token) return literal(token.text);
		const { letter, count } = token;
		return Object.hasOwn(jodaPieces, letter) ? jodaPieces[letter]!(count) : unsupported(letter.repeat(count));
	});
}
