/**
 * The calendar from 1900-01-01 to 2299-12-31, without time zones.
 *
 * A day has two numbers here. Its *day number* counts from 1970-01-01, which is what `date` and `date32` store. Its *index* counts from
 * 1900-01-01 and is always inside the calendar; {@link dayIndex} makes it. Most functions work on the index, and what they do with days that
 * would lie outside is that of Proton, down to its wrapping below 1900.
 */

export const secondsPerDay = 86400;
/** Index of 1970-01-01. */
export const epochIndex = 25567;
/** Number of days in the calendar. */
export const dayCount = 146097;
export const lastIndex = dayCount - 1;
export const minYear = 1900;
export const maxYear = 2299;
/** Day numbers of 1900-01-01 and of 2299-12-31. */
export const minDay = -epochIndex;
export const maxDay = lastIndex - epochIndex;

/** Day number of a date in the Gregorian calendar, for any year. */
export function daysFromCivil(year: number, month: number, day: number): number {
	const y = month <= 2 ? year - 1 : year;
	const era = Math.floor(y / 400);
	const yearOfEra = y - era * 400;
	const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
	return era * 146097 + yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear - 719468;
}

export interface CivilDate {
	year: number;
	month: number;
	day: number;
}

/** The date in the Gregorian calendar of a day number, for any year. */
export function civilFromDays(dayNumber: number): CivilDate {
	const z = dayNumber + 719468;
	const era = Math.floor(z / 146097);
	const dayOfEra = z - era * 146097;
	const yearOfEra = Math.floor(
		(dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365,
	);
	const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
	const mp = Math.floor((5 * dayOfYear + 2) / 153);
	const month = mp < 10 ? mp + 3 : mp - 9;
	return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day: dayOfYear - Math.floor((153 * mp + 2) / 5) + 1 };
}

export function isLeapYear(year: number): boolean {
	return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

const monthLengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Tables by index: the year, the month (1 to 12), the day of the month (1 to 31) and the number of days in the month. */
export const yearOf = new Uint16Array(dayCount);
export const monthOf = new Uint8Array(dayCount);
export const dayOfMonthOf = new Uint8Array(dayCount);
export const daysInMonthOf = new Uint8Array(dayCount);
/** Index of the first day of each month, starting with January 1900. */
export const monthStart = new Int32Array((maxYear - minYear + 1) * 12);

for (let year = minYear, index = 0, months = 0; year <= maxYear; year++) {
	for (let month = 1; month <= 12; month++) {
		const length = month === 2 && isLeapYear(year) ? 29 : monthLengths[month - 1]!;
		monthStart[months++] = index;
		yearOf.fill(year, index, index + length);
		monthOf.fill(month, index, index + length);
		daysInMonthOf.fill(length, index, index + length);
		for (let day = 1; day <= length; day++) dayOfMonthOf[index++] = day;
	}
}

/** Index of a day number. Days outside of the calendar, on both sides, become its last day. */
export function dayIndex(day: number): number {
	const index = day + epochIndex;
	return index >= 0 && index < dayCount ? index : lastIndex;
}

/** Index of the day `delta` days later. As in Proton, days before 1900 become the last day of the calendar. */
export function shiftIndex(index: number, delta: number): number {
	const shifted = index + delta;
	if (shifted >= 0 && shifted < dayCount) return shifted;
	// Only the low 32 bits count.
	const wrapped = shifted % 0x1_0000_0000;
	return wrapped >= 0 && wrapped < dayCount ? wrapped : lastIndex;
}

/** 1 for Monday to 7 for Sunday. */
export function dayOfWeek(index: number): number {
	return (index % 7) + 1;
}

/** Day of the week by the mode of `to_day_of_week`: whether weeks start on Sunday, and whether days count from 0. */
export function dayOfWeekWithMode(index: number, mode: number): number {
	const sundayFirst = (mode & 3) >= 2;
	const fromZero = (mode & 3) === 1 || (mode & 3) === 2;
	const day = sundayFirst ? ((index + 1) % 7) + 1 : (index % 7) + 1;
	return fromZero ? day - 1 : day;
}

export function yearStart(year: number): number {
	return monthStart[(year - minYear) * 12]!;
}

/** 1 for January 1. As in Proton, the last day of the calendar has the number of the day before. */
export function dayOfYear(index: number): number {
	return shiftIndex(index, 1) - yearStart(yearOf[index]!);
}

export function quarterOf(index: number): number {
	return Math.trunc((monthOf[index]! + 2) / 3);
}

/** The Monday of the week. */
export function startOfWeek(index: number): number {
	return index - (index % 7);
}

export function startOfMonth(index: number): number {
	return index - dayOfMonthOf[index]! + 1;
}

export function endOfMonth(index: number): number {
	return index - dayOfMonthOf[index]! + daysInMonthOf[index]!;
}

export function startOfQuarter(index: number): number {
	const month = monthOf[index]! - 1;
	return monthStart[(yearOf[index]! - minYear) * 12 + month - (month % 3)]!;
}

export function startOfYear(index: number): number {
	return yearStart(yearOf[index]!);
}

/** The year that has the most days of the week. */
export function isoYear(index: number): number {
	return yearOf[shiftIndex(index, 3 - (index % 7))]!;
}

/** The Monday that starts the ISO year. */
export function startOfIsoYear(index: number): number {
	const first = yearStart(isoYear(index));
	const weekday = first % 7;
	return weekday < 4 ? first - weekday : first + 7 - weekday;
}

export function isoWeek(index: number): number {
	return 1 + Math.trunc((startOfWeek(index) - startOfIsoYear(index)) / 7);
}

/** Bits of the mode of `to_week` and `to_year_week`. */
const mondayFirst = 1;
const weekOfYear = 2;
const firstWeekday = 4;
const newYearDay = 8;

function daysInYear(year: number): number {
	return isLeapYear(year) ? 366 : 365;
}

/** The year and the week as `year * 100 + week`. */
export function yearWeek(index: number, weekMode: number): number {
	const both = yearAndWeek(index, weekMode);
	return (both >> 8) * 100 + (both & 0xff);
}

/** The week alone. */
export function weekOfMode(index: number, weekMode: number): number {
	return yearAndWeek(index, weekMode) & 0xff;
}

/** The year in the bits from 8 on, and the week below. */
function yearAndWeek(index: number, weekMode: number): number {
	let mode = weekMode & 7;
	if (!(mode & mondayFirst)) mode ^= firstWeekday;
	const monday = (mode & mondayFirst) !== 0;
	if (weekMode & newYearDay) return yearWeekFromNewYear(index, monday);

	// Weeks count from the first weekday of the year, or else from the first week with four or more days.
	const byWeekday = (mode & firstWeekday) !== 0;
	let withYear = (mode & weekOfYear) !== 0;
	let year = yearOf[index]!;
	let first = yearStart(year);
	// 0 for the first day of a week
	let weekday = monday ? first % 7 : (first + 1) % 7;
	if (monthOf[index] === 1 && dayOfMonthOf[index]! <= 7 - weekday) {
		if (!withYear && (byWeekday ? weekday !== 0 : weekday >= 4)) return year << 8;
		withYear = true;
		year--;
		const days = daysInYear(year);
		first -= days;
		weekday = (weekday + 53 * 7 - days) % 7;
	}
	const skipsFirst = byWeekday ? weekday !== 0 : weekday >= 4;
	const days = (index - (skipsFirst ? first + 7 - weekday : first - weekday)) & 0xffff;
	if (withYear && days >= 52 * 7) {
		const next = (weekday + daysInYear(year)) % 7;
		if (byWeekday ? next === 0 : next < 4) return ((year + 1) << 8) | 1;
	}
	return (year << 8) | ((Math.trunc(days / 7) + 1) & 0xff);
}

/** Week 1 is the one that has January 1. */
function yearWeekFromNewYear(index: number, monday: boolean): number {
	const offset = monday ? 0 : 1;
	const year = yearOf[shiftIndex(index, 7 - dayOfWeek(shiftIndex(index, offset)))]!;
	const start = (day: number) => (monday ? startOfWeek(day) : shiftIndex(day, -(dayOfWeek(day) % 7)));
	return (year << 8) | ((Math.trunc(shiftIndex(start(index), -start(yearStart(year))) / 7) + 1) & 0xff);
}

/** Years of dates have 16 bits in Proton. */
function toInt16(year: number): number {
	return (year << 16) >> 16;
}

/** Index of a date. Wrong months and days and years before 1900 give 1900-01-01, years after 2299 the last day. */
export function indexOfDate(anyYear: number, month: number, day: number): number {
	const year = toInt16(anyYear);
	if (year < minYear || month < 1 || month > 12 || day < 1 || day > 31) return 0;
	if (year > maxYear) return lastIndex;
	return Math.min(monthStart[(year - minYear) * 12 + month - 1]! + day - 1, lastIndex);
}

/** Number of days in a month; 31 for years outside of the calendar. */
export function daysInMonth(anyYear: number, month: number): number {
	const year = toInt16(anyYear);
	if (year < minYear || year > maxYear) return 31;
	return daysInMonthOf[monthStart[(year - minYear) * 12 + month - 1]!]!;
}

/** Index of the same day some months later, or of the last day of that month if it is shorter. */
export function addMonths(index: number, delta: number): number {
	const months = yearOf[index]! * 12 + monthOf[index]! - 1 + delta;
	const year = Math.floor(months / 12);
	const month = months - year * 12 + 1;
	return indexOfDate(year, month, Math.min(dayOfMonthOf[index]!, daysInMonth(year, month)));
}

export function addYears(index: number, delta: number): number {
	const year = yearOf[index]! + delta;
	const month = monthOf[index]!;
	const day = dayOfMonthOf[index]!;
	return indexOfDate(year, month, month === 2 && day === 29 ? Math.min(day, daysInMonth(year, month)) : day);
}
