import { type Column, type ColumnConst, type ColumnString, ColumnVector, StringBuilder } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { TimeZone } from "../../common/time-zone.ts";
import { DateTimeType, types } from "../../types/index.ts";
import { castColumn } from "../core/cast.ts";
import { columnName } from "../core/convert-numbers.ts";
import { register } from "../core/define.ts";
import { type Argument, constantValue, type FunctionContext, type FunctionDefinition } from "../function.ts";
import { jodaFormat, Moments, mysqlFormat, type Piece } from "./format-pieces.ts";
import { isDay, isMoment, isWholeNumber, typeZone, zoneOf } from "./moments.ts";

interface Variant {
	readonly name: string;
	readonly aliases?: readonly string[];
	/** Takes numbers of seconds too, and without a format turns them into a `datetime`. */
	readonly takesNumbers: boolean;
	readonly joda: boolean;
}

/** From this number of rows on, rows of one day share a text that is written once. */
const SHARE_FROM = 256;

/** The first row of each day, and for all rows which of these has its day. Nothing if there are too many days. */
function daysOf({ indexes }: Moments): { firsts: Int32Array; days: Int32Array } | undefined {
	let least = indexes[0]!;
	let greatest = least;
	for (const index of indexes) {
		if (index < least) least = index;
		else if (index > greatest) greatest = index;
	}
	if (greatest - least >= indexes.length >> 2) return undefined;
	const places = new Int32Array(greatest - least + 1).fill(-1);
	const firsts: number[] = [];
	const days = indexes.map((index, row) => {
		const place = places[index - least]!;
		return place >= 0 ? place : (places[index - least] = firsts.push(row) - 1);
	});
	return { firsts: Int32Array.from(firsts), days };
}

/** Writes the rows of a column. */
function format(moment: Argument, zone: TimeZone, pieces: readonly Piece[], rows: number): ColumnString {
	const moments = new Moments(moment, zone);
	if (rows >= SHARE_FROM && pieces.every(({ byDay }) => byDay)) {
		const shared = daysOf(moments);
		if (shared) {
			const { firsts, days } = shared;
			const some = { ...moment, column: moment.column.full().gather(firsts) };
			return format(some, zone, pieces, firsts.length).gather(days);
		}
	}
	const result = new StringBuilder(rows);
	if (rows === 0) return result.finish();
	const width = pieces.reduce((sum, piece) => sum + piece.width(moments.scale), 0);
	const writers = pieces.map((piece) => piece.bind(moments));
	for (let row = 0; row < rows; row++) {
		let at = result.reserve(width);
		const { chars } = result;
		for (const write of writers) at = write(chars, at, row);
		result.commit(at);
	}
	return result.finish();
}

/** Writes rows that have a time zone each. */
function formatInZones(moment: Argument, zones: Column, pieces: readonly Piece[], rows: number): ColumnString {
	const rowsOfZones = new Map<string, number[]>();
	for (let row = 0; row < rows; row++) {
		const name = zones.get(row) as string;
		const others = rowsOfZones.get(name);
		if (others) others.push(row);
		else {
			if (name === "") throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Provided time zone must be non-empty");
			TimeZone.get(name);
			rowsOfZones.set(name, [row]);
		}
	}
	const all = new StringBuilder(rows);
	const places = new Int32Array(rows);
	for (const [name, ownRows] of rowsOfZones) {
		const part = { ...moment, column: moment.column.full().gather(Int32Array.from(ownRows)) };
		for (const [i, row] of ownRows.entries()) places[row] = all.size + i;
		all.appendRange(format(part, TimeZone.get(name), pieces, ownRows.length), 0, ownRows.length);
	}
	return all.finish().gather(places);
}

/** Numbers of seconds as a column of `datetime`. */
function numbersAsTimes(name: string, { column, type }: Argument): Argument {
	const source = column.full();
	if (!(source instanceof ColumnVector)) {
		throw new DbError("ILLEGAL_COLUMN", `Illegal column ${columnName(source, type)} of function ${name}, must be integer or datetime`);
	}
	const { data } = source;
	const seconds = new Uint32Array(source.size);
	if (data instanceof BigInt64Array || data instanceof BigUint64Array) {
		const { words } = source;
		for (let row = 0; row < seconds.length; row++) seconds[row] = words[2 * row]!;
	} else for (let row = 0; row < seconds.length; row++) seconds[row] = data[row]!;
	return { name: "", type: new DateTimeType(), column: new ColumnVector("u32", seconds) };
}

function defineFormat({ name, aliases, takesNumbers, joda }: Variant): FunctionDefinition {
	const parse = (text: string, { settings }: FunctionContext) =>
		joda ? jodaFormat(text) : mysqlFormat(text, settings.bool("formatdatetime_parsedatetime_m_is_month_name"), name);
	return {
		name,
		...(aliases && { aliases }),
		constantArguments: [1],
		returnType(args) {
			const [first, second, third] = args.map(({ type }) => type);
			const wrong = (type: string, message: string): never => {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type} of ${message}`);
			};
			if (args.length > 3 || args.length < (takesNumbers ? 1 : 2)) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be ${takesNumbers ? "1, 2 or 3" : "2 or 3"}`,
				);
			}
			const isGood = isWholeNumber(first!) ? takesNumbers : isMoment(first!) && (args.length > 1 || !takesNumbers);
			if (!isGood) {
				const rule = !takesNumbers
					? ". Should be a date or a date with time"
					: args.length === 1
						? " when arguments size is 1. Should be integer"
						: " when arguments size is 2 or 3. Should be a integer or a date with time";
				wrong(first!.name, `first argument of function ${name}${rule}`);
			}
			if (args.length === 2 && second!.id !== "string") wrong(second!.name, `second argument of function ${name}. Must be string.`);
			if (args.length === 3 && third!.id !== "string") wrong(third!.name, `third argument of function ${name}. Must be string.`);
			return args.length === 1 ? new DateTimeType() : types.string;
		},
		execute(args, resultType, rows, context) {
			const [source, text, zones] = args;
			if (!text) return castColumn(source!.column, source!.type, resultType, context);
			const moment = isMoment(source!.type) ? source! : numbersAsTimes(name, source!);
			if (text.type.id !== "string") {
				const column = columnName((text.column as ColumnConst).data, text.type);
				throw new DbError(
					"ILLEGAL_COLUMN",
					`Illegal column const(${column}) of second ('format') argument of function ${name}. Must be constant string`,
				);
			}
			const zone = zones?.column.isConst && rows > 0 && !source!.column.isConst ? zoneOf(args, 2) : undefined;
			const pieces = parse(constantValue(text) as string, context);
			if (zones && !zone) return formatInZones(moment, zones.column, pieces, rows);
			// Dates have the time zone of the server, whatever is given.
			const own = isDay(moment.type) ? typeZone(undefined) : (zone ?? typeZone(source!.type));
			return format(moment, own, pieces, rows);
		},
	};
}

register(
	...[
		{ name: "format_datetime", aliases: ["DATE_FORMAT"], takesNumbers: false, joda: false },
		{ name: "from_unix_timestamp", aliases: ["from_unixtime"], takesNumbers: true, joda: false },
		{ name: "format_datetime_in_joda_syntax", takesNumbers: false, joda: true },
		{ name: "from_unix_timestamp_in_joda_syntax", takesNumbers: true, joda: true },
	].map(defineFormat),
);
