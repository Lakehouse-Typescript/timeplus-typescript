import { ColumnNullable, ColumnVector, StringBuilder } from "../../columns/index.ts";
import { ByteReader } from "../../common/bytes.ts";
import { putPair } from "../../common/date-text.ts";
import { civilFromDays, daysFromCivil, isLeapYear } from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import { expectByte, notExpected } from "../../serialization/read-text.ts";
import { isStringOrFixedString, NullableType, types } from "../../types/index.ts";
import { convertNumbers } from "../core/convert-numbers.ts";
import { textsOf } from "../core/convert-text.ts";
import { dataOf, register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { isWholeNumber } from "./moments.ts";

/** Modified Julian Days count from 1858-11-17. This is the one of 1970-01-01. */
const julianEpoch = 40587;
/** The days of 0000-01-01 and 9999-12-31. */
const firstJulianDay = -678941;
const lastJulianDay = 2973119;

const dash = 45;

const daysInMonth = (year: number, month: number) => (month === 2 ? (isLeapYear(year) ? 29 : 28) : 30 + ((month + (month >> 3)) & 1));

function readDigits(input: ByteReader, count: number): number {
	const fail = (what: string) => new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot ${what}`);
	let number = 0;
	for (let i = 0; i < count; i++) {
		if (input.atEnd) throw fail("parse input: expected a digit at the end of stream");
		const digit = input.u8() - 48;
		if (digit < 0 || digit > 9) throw fail("read input: expected a digit but got something else");
		number = number * 10 + digit;
	}
	return number;
}

/** Reads `YYYY-MM-DD` with any year. Unlike the readers of dates it takes nothing else. */
function readJulianDay(input: ByteReader): number {
	const year = readDigits(input, 4);
	expectByte(input, dash);
	const month = readDigits(input, 2);
	expectByte(input, dash);
	const day = readDigits(input, 2);
	if (!input.atEnd) notExpected("eof", input);
	if (month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)) return daysFromCivil(year, month, day) + julianEpoch;
	const parts = [String(year).padStart(4, "0"), String(month).padStart(2, "0"), String(day).padStart(2, "0")];
	throw new DbError("CANNOT_PARSE_DATE", `Invalid date: ${parts.join("-")}`);
}

const increasing = () => ({ increasing: true, always: true });

function toJulianDay(name: string, orNull: boolean): FunctionDefinition {
	return {
		name,
		arity: 1,
		injective: true,
		monotonicity: increasing,
		returnType([text]) {
			if (!isStringOrFixedString(text!.type)) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `The argument of function ${name} must be string or fixed_string`);
			}
			return orNull ? new NullableType(types.int32) : types.int32;
		},
		execute([text], _type, rows) {
			const { chars, start, end } = textsOf(text!.column.full());
			const input = new ByteReader(chars);
			const result = new Int32Array(rows);
			const nulls = new Uint8Array(orNull ? rows : 0);
			for (let row = 0; row < rows; row++) {
				input.position = start(row);
				input.end = end(row);
				try {
					result[row] = readJulianDay(input);
				} catch (error) {
					if (!orNull || !(error instanceof DbError)) throw error;
					nulls[row] = 1;
				}
			}
			const days = new ColumnVector("i32", result);
			return orNull ? new ColumnNullable(days, nulls) : days;
		},
	};
}

function fromJulianDay(name: string, orNull: boolean): FunctionDefinition {
	return {
		name,
		arity: 1,
		injective: true,
		monotonicity: increasing,
		returnType([day]) {
			if (!isWholeNumber(day!.type)) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `The argument of function ${name} must be integral`);
			}
			return orNull ? new NullableType(types.string) : types.string;
		},
		execute([arg], _type, rows) {
			// Numbers that floats do not hold exactly are far outside of the calendar anyway.
			const days = (convertNumbers(dataOf(arg!.column), "f64", arg!.column.isConst ? 1 : rows) as ColumnVector).data as Float64Array;
			const texts = new StringBuilder(rows, rows * 10);
			const nulls = new Uint8Array(orNull ? rows : 0);
			for (let row = 0; row < rows; row++) {
				const julianDay = days[arg!.column.isConst ? 0 : row]!;
				const at = texts.reserve(10);
				if (julianDay >= firstJulianDay && julianDay <= lastJulianDay) {
					const { year, month, day } = civilFromDays(julianDay - julianEpoch);
					const { chars } = texts;
					putPair(chars, at, Math.trunc(year / 100));
					putPair(chars, at + 2, year % 100);
					chars[at + 4] = dash;
					putPair(chars, at + 5, month);
					chars[at + 7] = dash;
					putPair(chars, at + 8, day);
					texts.commit(at + 10);
				} else if (orNull) {
					texts.commit(at);
					nulls[row] = 1;
				} else throw new DbError("CANNOT_FORMAT_DATETIME", "Value cannot be represented as date because it's out of range");
			}
			const column = texts.finish();
			return orNull ? new ColumnNullable(column, nulls) : column;
		},
	};
}

register(
	toJulianDay("to_modified_julian_day", false),
	toJulianDay("to_modified_julian_day_or_null", true),
	fromJulianDay("from_modified_julian_day", false),
	fromJulianDay("from_modified_julian_day_or_null", true),
);
