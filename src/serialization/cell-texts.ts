import { type Column, ColumnLowCardinality, ColumnString } from "../columns/index.ts";
import { ByteWriter } from "../common/bytes.ts";
import { joinBytes } from "../common/compression/transform.ts";
import { SplitTicks } from "../common/date-text.ts";
import { type Kernels, kernels } from "../common/kernels/index.ts";
import {
	bool,
	day,
	day32,
	decimal32,
	decimal64,
	float32,
	float64,
	signed32,
	signed64,
	small,
	string,
	time,
	time64,
	unsigned32,
	unsigned64,
} from "./cell-ways.ts";
import type { CellSource, CellWriter } from "./cell-writer.ts";
import type { FormatSettings } from "./format-settings.ts";
import { widen } from "./integer-texts.ts";
import { powersOfTen } from "./powers-of-ten.ts";
import type { TextMode } from "./serialization.ts";
import { type EscapeRules, escapeRules } from "./write-text.ts";

/** Texts in the memory of the kernels, one for each row: where their starts and ends are, and what to add to these. */
export interface PlacedTexts {
	readonly starts: number;
	readonly ends: number;
	readonly base: number;
	/** Bytes of all of them. */
	readonly total: number;
}

/** The texts of a column in some rows, which are not written yet. */
export interface CellTexts {
	/** Bytes of memory for the texts and for what is needed to write them. */
	readonly size: number;
	/** What to write in front of each text and behind it, or 0. */
	readonly quote: number;
	/** Writes the texts to the memory from `at` on, which is a multiple of 8. Several texts of a row stand one behind the other. */
	write(quick: Kernels, at: number): readonly PlacedTexts[];
}

/** Kernels write up to so many bytes behind their output, and read as many behind their input. */
export const SPARE = 32;
/** The longest texts of integers, floats and decimal numbers. */
const LONGEST_INTEGER = 20;
const LONGEST_FLOAT = 26;
const LONGEST_DECIMAL = 21;

export const align = (place: number): number => (place + 7) & ~7;

/** Texts one behind the other in `room` bytes, and in front of them their ends, of which the first one is 0. `input` bytes come first. */
function inOneRow(count: number, room: number, input: number, write: (quick: Kernels, at: number, ends: number, texts: number) => number) {
	const endsAt = align(input);
	const textsAt = endsAt + 4 * (count + 1);
	return {
		size: textsAt + room + SPARE,
		write(quick: Kernels, at: number): PlacedTexts {
			new Uint32Array(quick.bytes(0).buffer, at + endsAt, 1)[0] = 0;
			const total = write(quick, at, at + endsAt + 4, at + textsAt);
			return { starts: at + endsAt, ends: at + endsAt + 4, base: at + textsAt, total };
		},
	};
}

type Texts = ReturnType<typeof inOneRow>;

/** Texts that all have the same size. */
function ofOneSize(count: number, length: number, input: number, write: (quick: Kernels, at: number, texts: number) => void): Texts {
	return inOneRow(count, count * length, input, (quick, at, endsAt, textsAt) => {
		const ends = new Uint32Array(quick.bytes(0).buffer, endsAt, count);
		for (let i = 0; i < count; i++) ends[i] = (i + 1) * length;
		write(quick, at, textsAt);
		return count * length;
	});
}

/** Puts integers of 64 bits into the memory of the kernels. */
type Put = (words: Int32Array) => void;

function integerInput({ way, integers, small }: CellSource, start: number, end: number): Put {
	if (way === signed64 || way === unsigned64 || way === decimal64 || way === time64) {
		return (words) => words.set(integers.subarray(2 * start, 2 * end));
	}
	const values = way === signed32 || way === unsigned32 || way === day32 || way === decimal32 || way === time ? integers : small;
	const isSigned = way !== time && (values instanceof Int8Array || values instanceof Int16Array || values instanceof Int32Array);
	return (words) => widen(values.subarray(start, end), isSigned, words);
}

const wordsAt = ({ bytes }: Kernels, at: number, count: number): Int32Array => new Int32Array(bytes(0).buffer, at, 2 * count);

function floatTexts({ floats, way }: CellSource, mode: TextMode, start: number, end: number): Texts | undefined {
	const values = floats.subarray(start, end);
	// JSON has no words for these.
	if (mode === "json") for (let i = 0; i < values.length; i++) if (!Number.isFinite(values[i]!)) return undefined;
	const powers = powersOfTen();
	const isSingle = way === float32 ? 1 : 0;
	const powersAt = 8 * values.length;
	const noteAt = powersAt + powers.length;
	return inOneRow(values.length, LONGEST_FLOAT * values.length, noteAt + 80, ({ run, bytes }, at, endsAt, textsAt) => {
		const memory = bytes(0);
		memory.set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength), at);
		memory.set(powers, at + powersAt);
		return run.floats_write(at, values.length, isSingle, at + powersAt, at + noteAt, endsAt, textsAt);
	});
}

function stringTexts({ chars, offsets }: CellSource, rules: EscapeRules | undefined, start: number, end: number): Texts {
	const count = end - start;
	const first = offsets[start]!;
	const length = offsets[end]! - first;
	if (!rules) {
		return inOneRow(count, length, 0, (quick, _, endsAt, textsAt) => {
			const memory = quick.bytes(0);
			const ends = new Uint32Array(memory.buffer, endsAt, count);
			for (let i = 0; i < count; i++) ends[i] = offsets[start + i + 1]! - first;
			memory.set(chars.subarray(first, first + length), textsAt);
			return length;
		});
	}
	const { table, low, marks, longest } = rules;
	const charsAt = table.length + 4 * (count + 1);
	return inOneRow(count, longest * length, charsAt + length + SPARE, ({ run, bytes }, at, endsAt, textsAt) => {
		const memory = bytes(0);
		memory.set(table, at);
		const places = new Uint32Array(memory.buffer, at + table.length, count + 1);
		for (let i = 0; i <= count; i++) places[i] = offsets[start + i]! - first;
		memory.set(chars.subarray(first, first + length), at + charsAt);
		return run.texts_escape(at + table.length, count, at + charsAt, at, low, marks, endsAt, textsAt);
	});
}

const split = new SplitTicks();
/** The kernel counts from 1900 on. */
const EARLIEST = -2208988800;

/** The seconds to add to times for what the clock shows. Nothing if one of them is outside of the years that clocks know. */
function shiftsOf({ way, integers, scale, zone }: CellSource, start: number, end: number): Int32Array | undefined {
	const shifts = new Int32Array(end - start);
	const perSecond = 10 ** scale;
	for (let i = start; i < end; i++) {
		let seconds = integers[i]!;
		if (way === time64) {
			// Not exact for many digits, which only matters near the ends of a stretch.
			seconds = Math.floor((integers[2 * i + 1]! * 0x1_0000_0000 + (integers[2 * i]! >>> 0)) / perSecond);
			if (seconds < zone.from + 1 || seconds >= zone.until - 1) {
				split.set(integers[2 * i]!, integers[2 * i + 1]!, scale);
				if (!split.exact) return undefined;
				seconds = split.seconds;
			}
		}
		if ((seconds < zone.from || seconds >= zone.until) && !zone.seek(seconds)) return undefined;
		if (seconds < EARLIEST) return undefined;
		shifts[i - start] = zone.offset;
	}
	return shifts;
}

function timeTexts(source: CellSource, start: number, end: number): Texts | undefined {
	const count = end - start;
	const shifts = shiftsOf(source, start, end);
	if (!shifts) return undefined;
	const put = integerInput(source, start, end);
	const scale = source.way === time64 ? source.scale : 0;
	return ofOneSize(count, scale === 0 ? 19 : 20 + scale, 12 * count, (quick, at, textsAt) => {
		put(wordsAt(quick, at, count));
		new Int32Array(quick.bytes(0).buffer, at + 8 * count, count).set(shifts);
		quick.run.times_write(at, count, at + 8 * count, scale, textsAt);
	});
}

/** The days that the tables of the calendar have: 1900 to 2299. */
const FIRST_DAY = -25567;
const LAST_DAY = 120529;

function dayTexts(source: CellSource, start: number, end: number): Texts | undefined {
	const count = end - start;
	if (source.way === day32) {
		for (let i = start; i < end; i++) if (source.integers[i]! < FIRST_DAY || source.integers[i]! > LAST_DAY) return undefined;
	}
	const put = integerInput(source, start, end);
	return ofOneSize(count, 10, 8 * count, (quick, at, textsAt) => {
		put(wordsAt(quick, at, count));
		quick.run.days_write(at, count, textsAt);
	});
}

function decimalTexts(source: CellSource, zeros: boolean, start: number, end: number): Texts {
	const count = end - start;
	const { scale } = source;
	const put = integerInput(source, start, end);
	return inOneRow(count, LONGEST_DECIMAL * count, 8 * count, (quick, at, endsAt, textsAt) => {
		put(wordsAt(quick, at, count));
		if (scale === 0) return quick.run.integers_write(at, count, 1, endsAt, textsAt);
		return quick.run.decimals_write(at, count, scale, zeros ? 1 : 0, endsAt, textsAt);
	});
}

function integerTexts(source: CellSource, start: number, end: number): Texts {
	const count = end - start;
	const { way } = source;
	const put = integerInput(source, start, end);
	// Smaller unsigned integers are no less than 0 with 64 bits.
	const isSigned = way === unsigned64 ? 0 : 1;
	return inOneRow(count, LONGEST_INTEGER * count, 8 * count, (quick, at, endsAt, textsAt) => {
		put(wordsAt(quick, at, count));
		return quick.run.integers_write(at, count, isSigned, endsAt, textsAt);
	});
}

/** The texts of the values in a column, without nulls and quotes. Nothing if there is no quick way. */
function plainTexts(source: CellSource, mode: TextMode, settings: FormatSettings, start: number, end: number): Texts | undefined {
	switch (source.way) {
		case signed64:
		case unsigned64:
		case signed32:
		case unsigned32:
		case small:
			return integerTexts(source, start, end);
		case float64:
		case float32:
			return floatTexts(source, mode, start, end);
		case day:
		case day32:
			return dayTexts(source, start, end);
		case time:
		case time64:
			return timeTexts(source, start, end);
		case decimal32:
		case decimal64:
			return decimalTexts(source, settings.decimalTrailingZeros, start, end);
		case string:
			if (mode === "raw" || mode === "plain") return stringTexts(source, undefined, start, end);
			if (mode === "csv") return stringTexts(source, escapeRules("csv"), start, end);
			if (mode === "json") return stringTexts(source, escapeRules("json", settings.json.escapeSlashes), start, end);
			return stringTexts(source, escapeRules("escaped"), start, end);
		default:
			return undefined;
	}
}

/** So many texts of a column are made at once. Fewer than the least are not worth the way to the kernel. */
const CHUNK = 1 << 12;
const LEAST = 32;

/** The texts of all values of a column as `to_string` gives them. Nothing if there is no quick way. */
export function columnTexts(writer: CellWriter, column: Column, settings: FormatSettings): ColumnString | undefined {
	const rows = column.size;
	const quick = kernels();
	if (!quick || rows < LEAST) return undefined;
	const source = writer.sourceOf("plain", column, settings);
	if (source.way === string) return undefined;
	const offsets = new Uint32Array(rows + 1);
	const pieces: Uint8Array[] = [];
	let written = 0;
	for (let start = 0; start < rows; start += CHUNK) {
		const end = Math.min(start + CHUNK, rows);
		const texts = plainTexts(source, "plain", settings, start, end);
		if (!texts) return undefined;
		quick.bytes(texts.size);
		const { ends, base, total } = texts.write(quick, 0);
		const memory = quick.bytes(0);
		const places = new Uint32Array(memory.buffer, ends, end - start);
		for (let i = 0; i < places.length; i++) offsets[start + i + 1] = written + places[i]!;
		pieces.push(memory.slice(base, base + total));
		written += total;
	}
	return new ColumnString(offsets, pieces.length === 1 ? pieces[0]! : joinBytes(pieces));
}

const stringQuotes: Partial<Record<TextMode, number>> = { csv: 34, json: 34, quoted: 39 };

interface Piece {
	readonly start: number;
	readonly end: number;
}

/** Texts of which each row takes one, given by its number. */
function chosen(count: number, texts: readonly Uint8Array[], choose: (row: number) => number): Texts {
	const pieces: Piece[] = [];
	const joined = new ByteWriter();
	for (const text of texts) {
		pieces.push({ start: joined.length, end: joined.length + text.length });
		joined.append(text);
	}
	const textsAt = 8 * count;
	return {
		size: textsAt + joined.length + SPARE,
		write({ bytes }, at) {
			const memory = bytes(0);
			memory.set(joined.view(), at + textsAt);
			const starts = new Uint32Array(memory.buffer, at, count);
			const ends = new Uint32Array(memory.buffer, at + 4 * count, count);
			let total = 0;
			for (let i = 0; i < count; i++) {
				const { start, end } = pieces[choose(i)]!;
				starts[i] = start;
				ends[i] = end;
				total += end - start;
			}
			return { starts: at, ends: at + 4 * count, base: at + textsAt, total };
		},
	};
}

const nothing = new Uint8Array(0);

/** The same texts for other rows: `rowOf` has the numbers of those to take, and rows with nulls get an empty one. */
function picked(texts: Texts, count: number, rowOf: (row: number) => number, isNull: (row: number) => boolean): Texts {
	const placesAt = align(texts.size);
	return {
		size: placesAt + 8 * count,
		write(quick, at) {
			const from = texts.write(quick, at);
			const { buffer } = quick.bytes(0);
			const ends = new Uint32Array(buffer, from.starts);
			const newStarts = new Uint32Array(buffer, at + placesAt, count);
			const newEnds = new Uint32Array(buffer, at + placesAt + 4 * count, count);
			let total = 0;
			for (let i = 0; i < count; i++) {
				const row = rowOf(i);
				const start = ends[row]!;
				const end = isNull(i) ? start : ends[row + 1]!;
				newStarts[i] = start;
				newEnds[i] = end;
				total += end - start;
			}
			return { starts: at + placesAt, ends: at + placesAt + 4 * count, base: from.base, total };
		},
	};
}

/** Writes several texts for each row. */
function together(parts: readonly Texts[], quote: number): CellTexts {
	return {
		size: parts.reduce((size, part) => size + align(part.size), 0),
		quote,
		write(quick, at) {
			let place = at;
			return parts.map((part) => {
				const texts = part.write(quick, place);
				place += align(part.size);
				return texts;
			});
		},
	};
}

/** Texts that the writer of the column makes one after the other. With `indent`, parts of JSON values stand on lines of their own. */
function slowTexts(
	writer: CellWriter,
	mode: TextMode,
	column: Column,
	start: number,
	end: number,
	settings: FormatSettings,
	indent: number | undefined,
): CellTexts {
	const output = new ByteWriter(64 * (end - start));
	const written = new Uint32Array(end - start);
	for (let row = start; row < end; row++) {
		if (indent === undefined) writer.writeText(mode, column, row, output, settings);
		else writer.writeJsonPretty(column, row, output, settings, indent);
		written[row - start] = output.length;
	}
	const texts = inOneRow(end - start, output.length, 0, (quick, _, endsAt, textsAt) => {
		const memory = quick.bytes(0);
		new Uint32Array(memory.buffer, endsAt, written.length).set(written);
		memory.set(output.view(), textsAt);
		return output.length;
	});
	return together([texts], 0);
}

/** The texts of a column from one row to another as `writer` writes them. */
export function cellTexts(
	writer: CellWriter,
	mode: TextMode,
	column: Column,
	start: number,
	end: number,
	settings: FormatSettings,
	indent?: number,
): CellTexts {
	const count = end - start;
	const source = writer.sourceOf(mode, column, settings);
	const { way, indexes, nulls, nullText } = source;
	const quote = way === string ? (stringQuotes[mode] ?? 0) : source.quote;
	const slow = (): CellTexts => slowTexts(writer, mode, column, start, end, settings, indent);

	const at = indexes ? (row: number): number => indexes[start + row]! : (row: number): number => start + row;
	const isNull = nulls ? (row: number): boolean => nulls[at(row)] !== 0 : (): boolean => false;
	let hasNulls = false;
	for (let row = 0; nulls !== undefined && row < count && !hasNulls; row++) hasNulls = isNull(row);
	// Proton writes 1 and 0 in JSON with indentation, which the serialization knows.
	if (way === bool && indent === undefined) {
		const { small, falseText, trueText } = source;
		const texts = [falseText, trueText, nullText];
		return together([chosen(count, texts, (row) => (isNull(row) ? 2 : small[at(row)] === 0 ? 0 : 1))], 0);
	}

	// A dictionary is written as a whole if it is not much larger than what is needed.
	const size = column instanceof ColumnLowCardinality ? column.dictionary.size : count;
	if (size > 2 * count) return slow();
	const plain = indexes ? plainTexts(source, mode, settings, 0, size) : plainTexts(source, mode, settings, start, end);
	if (!plain) return slow();
	if (!indexes && !hasNulls) return together([plain], quote);
	const values = picked(plain, count, indexes ? at : (row) => row, isNull);
	if (!hasNulls) return together([values], quote);
	const others = chosen(count, [nothing, nullText], (row) => (isNull(row) ? 1 : 0));
	if (quote === 0) return together([values, others], 0);
	const quotes = (): Texts => chosen(count, [Uint8Array.of(quote), nothing], (row) => (isNull(row) ? 1 : 0));
	return together([quotes(), values, quotes(), others], 0);
}
