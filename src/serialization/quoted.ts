import type { Column, ColumnBuilder, ColumnFixedString, ColumnVector, ColumnWide, FixedStringBuilder } from "../columns/index.ts";
import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { TimeZone } from "../common/calendar.ts";
import {
	parseDateTime64BestEffort,
	parseDateTimeBestEffort,
	tryParseDateTime64BestEffort,
	tryParseDateTimeBestEffort,
} from "../common/date-best-effort.ts";
import {
	readDate32Text,
	readDateText,
	readDateTime64Text,
	readDateTimeText,
	tryReadDate32Text,
	tryReadDateText,
	tryReadDateTime64Text,
	tryReadDateTimeText,
	writeDateText,
	writeDateTime64Iso,
	writeDateTime64Unix,
	writeDateTime64Words,
	writeDateTimeIso,
	writeDateTimeText,
} from "../common/date-text.ts";
import { DbError } from "../common/errors.ts";
import type { DateTime64Type, DateTimeType, DateType, Ipv4Type, Ipv6Type, UuidType } from "../types/index.ts";
import { type BaseSerialization, quoteOf, unexpectedRest } from "./base.ts";
import type { FormatSettings } from "./format-settings.ts";
import { FixedWidthSerialization } from "./number.ts";
import { readInteger, readIntegerChecked } from "./read-number.ts";
import { endOfInput, hexByte, isDigit, nextBytes, readCsvString, takeByte } from "./read-text.ts";
import type { TextMode } from "./serialization.ts";
import { FixedBytesSerialization } from "./simple.ts";
import { writeInteger } from "./write-text.ts";

/** Values that are text with no characters to escape, and that stand in quotes everywhere but in TSV. */
interface QuotedValue extends BaseSerialization {
	/** Name of the type in messages. */
	readonly label: string;
	parseValue(input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean, mode: TextMode): boolean;
}

function parseQuotedValue(
	self: QuotedValue,
	mode: TextMode,
	input: ByteReader,
	output: ColumnBuilder,
	settings: FormatSettings,
	strict: boolean,
): boolean {
	let quote = quoteOf(mode);
	if (mode === "csv") {
		if (input.atEnd) return strict ? endOfInput() : false;
		const first = input.peek();
		quote = first === 34 || first === 39 ? first : 0;
	}
	if (quote !== 0 && !takeByte(input, quote, strict)) return false;
	if (!self.parseValue(input, output, settings, strict, mode)) return false;
	if (quote !== 0) {
		if (input.peek() === quote) input.position++;
		else {
			output.pop(1);
			return takeByte(input, quote, strict);
		}
	}
	if (mode !== "plain" || input.atEnd) return true;
	if (strict) unexpectedRest(self, input, output, settings, self.label);
	output.pop(1);
	return false;
}

abstract class QuotedNumberSerialization extends FixedWidthSerialization implements QuotedValue {
	abstract readonly label: string;
	protected abstract writeValue(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void;
	abstract parseValue(input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean, mode: TextMode): boolean;

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const quote = quoteOf(mode);
		if (quote !== 0) output.u8(quote);
		this.writeValue(column, row, output, settings);
		if (quote !== 0) output.u8(quote);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		if (mode === "raw") return this.parseRaw(input, output, settings, strict);
		return parseQuotedValue(this, mode, input, output, settings, strict);
	}
}

export class DateSerialization extends QuotedNumberSerialization {
	readonly label: string;

	constructor(type: DateType) {
		super(type, type.kind);
		this.label = type.id;
	}

	protected writeValue(column: Column, row: number, output: ByteWriter): void {
		writeDateText(output, (column as ColumnVector).data[row] as number);
	}

	parseValue(input: ByteReader, output: ColumnBuilder, _settings: FormatSettings, strict: boolean, mode: TextMode): boolean {
		let day: number | undefined;
		if (this.kind === "u16") day = strict ? readDateText(input) : tryReadDateText(input);
		else day = strict ? readDate32Text(input) : tryReadDate32Text(input);
		if (day === undefined) return false;
		// CSV gives 1970-01-01 for dates that do not exist, and the other formats give 1900-01-01.
		output.append(mode === "csv" && day === -25567 && this.kind === "i32" && !isFirstDay(input) ? 0 : day);
		return true;
	}
}

/** True if the date in front of the position is 1900-01-01 itself. */
function isFirstDay(input: ByteReader): boolean {
	const text = bytesToString(input.bytes, Math.max(0, input.position - 10), input.position);
	return /1900(0101|\D0?1\D0?1)$/.test(text);
}

/** What `datetime` and `datetime64` share. */
abstract class TimeSerialization extends QuotedNumberSerialization {
	readonly zoneName: string;
	#zone: TimeZone | undefined;

	constructor(type: DateTimeType | DateTime64Type) {
		super(type, type.kind);
		this.zoneName = type.timeZone;
	}

	get zone(): TimeZone {
		this.#zone ??= TimeZone.get(this.zoneName);
		return this.#zone;
	}

	/** Reads a number that stands without quotes. */
	protected abstract parseNumber(input: ByteReader, output: ColumnBuilder, strict: boolean, mode: TextMode): boolean;
	/** True if the value without quotes in CSV has to be found before it is read. */
	protected abstract findsCsvValue(settings: FormatSettings, strict: boolean): boolean;

	override parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		if ((mode === "quoted" && input.peek() !== 39) || (mode === "json" && input.peek() !== 34)) {
			return this.parseNumber(input, output, strict, mode);
		}
		if (mode === "csv" && !input.atEnd && input.peek() !== 34 && input.peek() !== 39 && this.findsCsvValue(settings, strict)) {
			const { bytes, start, end } = readCsvString(input, settings.csv, false, strict);
			const value = new ByteReader(bytes, start, end);
			if (!this.parseValue(value, output, settings, strict, mode)) return false;
			if (value.atEnd) return true;
			if (strict) unexpectedRest(this, input, output, settings, "DateTime");
			output.pop(1);
			return false;
		}
		return super.parse(mode, input, output, settings, strict);
	}
}

const usesOwnReader = (settings: FormatSettings) => settings.csv.delimiter === 44 && settings.dateTimeInput !== "basic";

export class DateTimeSerialization extends TimeSerialization {
	readonly label = "datetime";

	protected writeValue(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const time = (column as ColumnVector).data[row] as number;
		switch (settings.dateTimeOutput) {
			case "simple":
				writeDateTimeText(output, time, this.zone);
				break;
			case "iso":
				writeDateTimeIso(output, time);
				break;
			case "unix_timestamp":
				writeInteger(output, time);
		}
	}

	parseValue(input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		let time: number | undefined;
		if (settings.dateTimeInput === "basic") {
			time = strict ? readDateTimeText(input, this.zone) : tryReadDateTimeText(input, this.zone);
		} else {
			const american = settings.dateTimeInput === "best_effort_us";
			time = strict ? parseDateTimeBestEffort(input, this.zone, american) : tryParseDateTimeBestEffort(input, this.zone, american);
		}
		if (time === undefined) return false;
		output.append(Math.max(time, 0));
		return true;
	}

	protected parseNumber(input: ByteReader, output: ColumnBuilder, strict: boolean): boolean {
		const time = strict ? readInteger(input, true, true) : readIntegerChecked(input, 64, true);
		if (time === undefined) return false;
		output.append(time < 0 ? 0 : typeof time === "number" ? time : Number(BigInt.asUintN(32, time)));
		return true;
	}

	protected findsCsvValue(settings: FormatSettings): boolean {
		return usesOwnReader(settings);
	}
}

/** By how many digits a number of ticks looks like it has to be shifted, judged by the time that it is now. */
function guessScale(ticks: bigint): number {
	const ratio = BigInt.asUintN(64, ticks / BigInt(Math.floor(Date.now() / 1000)));
	if (ratio > 100n && ratio < 10_000n) return 3;
	if (ratio > 100_000n && ratio < 10_000_000n) return 6;
	if (ratio > 100_000_000n && ratio < 10_000_000_000n) return 9;
	return 0;
}

export class DateTime64Serialization extends TimeSerialization {
	declare readonly type: DateTime64Type;
	readonly label = "datetime64";

	protected writeValue(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { words } = column as ColumnVector;
		const { scale } = this.type;
		switch (settings.dateTimeOutput) {
			case "simple":
				writeDateTime64Words(output, words[2 * row]!, words[2 * row + 1]!, scale, this.zone);
				break;
			case "iso":
				writeDateTime64Iso(output, (column as ColumnVector).data[row] as bigint, scale);
				break;
			case "unix_timestamp":
				writeDateTime64Unix(output, (column as ColumnVector).data[row] as bigint, scale);
		}
	}

	/** Proton takes numbers of the size of milliseconds, microseconds and nanoseconds for these, whatever the scale is. */
	#rescale(ticks: bigint): bigint {
		const { scale } = this.type;
		if (scale % 3 !== 0) return ticks;
		const found = guessScale(ticks);
		if (scale > found) return BigInt.asIntN(64, ticks * 10n ** BigInt(scale - found));
		return scale < found ? ticks / 10n ** BigInt(found - scale) : ticks;
	}

	parseValue(input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean, mode: TextMode): boolean {
		const { scale } = this.type;
		let ticks: bigint | undefined;
		if (settings.dateTimeInput === "basic") {
			ticks = strict ? readDateTime64Text(input, scale, this.zone) : tryReadDateTime64Text(input, scale, this.zone);
		} else {
			const american = settings.dateTimeInput === "best_effort_us";
			ticks = strict
				? parseDateTime64BestEffort(input, scale, this.zone, american)
				: tryParseDateTime64BestEffort(input, scale, this.zone, american);
		}
		if (ticks === undefined) return false;
		output.append(strict && quoteOf(mode) !== 0 ? this.#rescale(ticks) : ticks);
		return true;
	}

	protected parseNumber(input: ByteReader, output: ColumnBuilder, strict: boolean): boolean {
		const value = strict ? readInteger(input, true, true) : readIntegerChecked(input, 64, true);
		if (value === undefined) return false;
		const ticks = BigInt.asIntN(64, BigInt(value));
		output.append(strict ? this.#rescale(ticks) : ticks);
		return true;
	}

	protected findsCsvValue(settings: FormatSettings, strict: boolean): boolean {
		return !strict && usesOwnReader(settings);
	}
}

const hexDigits = stringToBytes("0123456789abcdef");
/** Which byte of a uuid each pair of digits stands for. */
const uuidBytes = [7, 6, 5, 4, -1, 3, 2, -1, 1, 0, -1, 15, 14, -1, 13, 12, 11, 10, 9, 8];

/** Writes the 16 bytes that a uuid has in memory. */
export function writeUuidText(output: ByteWriter, bytes: Uint8Array, start: number): void {
	output.reserve(36);
	const target = output.bytes;
	let at = output.length;
	for (const index of uuidBytes) {
		if (index < 0) target[at++] = 45;
		else {
			const byte = bytes[start + index]!;
			target[at++] = hexDigits[byte >> 4]!;
			target[at++] = hexDigits[byte & 15]!;
		}
	}
	output.length = at;
}

/** Reads a uuid with or without dashes. */
export function readUuid(input: ByteReader, strict: boolean): bigint | undefined {
	const { bytes, position } = input;
	const available = Math.min(32, input.remaining);
	const dashes = available === 32 && bytes[position + 8] === 45;
	const size = dashes ? 36 : 32;
	if (input.remaining < size) {
		const [text] = nextBytes(input, size).split("\0");
		input.position = input.end;
		if (strict) throw new DbError("CANNOT_PARSE_UUID", `Cannot parse uuid ${text}`);
		return undefined;
	}
	let at = position;
	let first = 0n;
	let second = 0n;
	for (let i = 0; i < 16; i++) {
		if (dashes && (i === 4 || i === 6 || i === 8 || i === 10)) at++;
		const byte = BigInt(hexByte(bytes, at));
		if (i < 8) first = (first << 8n) | byte;
		else second = (second << 8n) | byte;
		at += 2;
	}
	input.position = at;
	return (second << 64n) | first;
}

export class UuidSerialization extends QuotedNumberSerialization {
	readonly label = "uuid";

	constructor(type: UuidType) {
		super(type, "u128");
	}

	protected writeValue(column: Column, row: number, output: ByteWriter): void {
		const { data } = column as ColumnWide;
		writeUuidText(output, viewOf(data), row * 16);
	}

	parseValue(input: ByteReader, output: ColumnBuilder, _settings: FormatSettings, strict: boolean): boolean {
		const value = readUuid(input, strict);
		if (value === undefined) return false;
		output.append(value);
		return true;
	}
}

let viewed: BigUint64Array | undefined;
let view: Uint8Array = new Uint8Array(0);

/** The bytes of an array; keeps the last ones, because it is asked for one row after the other. */
function viewOf(data: BigUint64Array): Uint8Array {
	if (viewed !== data) {
		viewed = data;
		view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	}
	return view;
}

export function writeIpv4Text(output: ByteWriter, address: number): void {
	for (let shift = 24; shift >= 0; shift -= 8) {
		writeInteger(output, (address >>> shift) & 255);
		if (shift > 0) output.u8(46);
	}
}

/** Reads the parts of an ipv4 address of which the first one may be known already. */
export function readIpv4(input: ByteReader, first = -1): number | undefined {
	const { bytes, end } = input;
	if (first > 255) return undefined;
	let address = Math.max(first, 0);
	for (let part = first < 0 ? 0 : 1; ; part++) {
		if (input.position >= end) return undefined;
		let value = 0;
		let length = 0;
		while (input.position < end && length <= 3 && isDigit(bytes[input.position]!)) {
			value = value * 10 + bytes[input.position++]! - 48;
			length++;
		}
		if (length === 0 || value > 255) return undefined;
		address = address * 256 + value;
		if (part === 3) return address;
		if (input.position >= end || bytes[input.position] !== 46) return undefined;
		input.position++;
	}
}

export class Ipv4Serialization extends QuotedNumberSerialization {
	readonly label = "ipv4";

	constructor(type: Ipv4Type) {
		super(type, type.kind);
	}

	protected writeValue(column: Column, row: number, output: ByteWriter): void {
		writeIpv4Text(output, (column as ColumnVector).data[row] as number);
	}

	parseValue(input: ByteReader, output: ColumnBuilder, _settings: FormatSettings, strict: boolean): boolean {
		const address = readIpv4(input);
		if (address === undefined) {
			if (strict) throw new DbError("CANNOT_PARSE_IPV4", `Cannot parse IPv4 ${nextBytes(input, input.remaining)}`);
			return false;
		}
		output.append(address);
		return true;
	}
}

/** Writes the 16 bytes of an ipv6 address, with the longest run of zeros left out. */
export function writeIpv6Text(output: ByteWriter, bytes: Uint8Array, start: number): void {
	const group = (i: number) => (bytes[start + 2 * i]! << 8) | bytes[start + 2 * i + 1]!;
	let zeros = -1;
	let length = 1;
	for (let i = 0; i < 8; i++) {
		let run = 0;
		while (i + run < 8 && group(i + run) === 0) run++;
		if (run > length) {
			zeros = i;
			length = run;
		}
		i += run;
	}
	for (let i = 0; i < 8; i++) {
		if (i === zeros) {
			output.u8(58);
			i += length - 1;
			continue;
		}
		if (i > 0) output.u8(58);
		if (i === 6 && zeros === 0 && (length === 6 || (length === 5 && group(5) === 0xffff))) {
			writeIpv4Text(output, ((group(6) << 16) | group(7)) >>> 0);
			return;
		}
		output.text(group(i).toString(16));
	}
	if (zeros >= 0 && zeros + length === 8) output.u8(58);
}

function hexDigit(byte: number): number {
	if (byte >= 48 && byte <= 57) return byte - 48;
	const lower = byte | 32;
	return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

/** Reads the groups of an ipv6 address, of which the first one may be known already; the `:` behind that is taken. */
function readIpv6Groups(input: ByteReader, target: Uint8Array, first = -1): boolean {
	const { bytes, end } = input;
	if (input.position >= end) return false;
	let groups = 0;
	let zeros = -1;
	let at = 0;
	target.fill(0);
	if (first >= 0) {
		target[at++] = first >> 8;
		target[at++] = first;
		if (bytes[input.position] === 58) {
			zeros = at;
			input.position++;
		}
		groups++;
	}
	let groupStarts = true;
	while (input.position < end && groups < 8) {
		if (bytes[input.position] === 58) {
			input.position++;
			if (input.position >= end) return false;
			groupStarts = true;
			if (bytes[input.position] === 58) {
				if (zeros >= 0) return false;
				zeros = at;
				input.position++;
				continue;
			}
			if (groups === 0) return false;
		}
		if (bytes[input.position] === 46) {
			// The last group was the first number of an ipv4 address.
			if ((groups <= 1 && zeros < 0) || groupStarts) return false;
			input.position++;
			if (input.position >= end) return false;
			groups--;
			at -= 2;
			const hex = [target[at]! >> 4, target[at]! & 15, target[at + 1]! >> 4, target[at + 1]! & 15];
			if (hex.some((digit) => digit > 9)) return false;
			const address = readIpv4(input, Number(hex.join("")));
			if (address === undefined) return false;
			for (let shift = 24; shift >= 0; shift -= 8) target[at++] = address / 2 ** shift;
			groups += 2;
			break;
		}
		if (!groupStarts) break;
		groupStarts = false;
		let value = 0;
		let digits = 0;
		for (; input.position < end && digits < 4; digits++) {
			const digit = hexDigit(bytes[input.position]!);
			if (digit < 0) break;
			value = value * 16 + digit;
			input.position++;
		}
		if (digits === 0) break;
		target[at++] = value >> 8;
		target[at++] = value;
		groups++;
	}
	if (groups < 8 && zeros < 0) return false;
	if (zeros >= 0) {
		target.copyWithin(16 - (at - zeros), zeros, at);
		target.fill(0, zeros, 16 - (at - zeros));
	}
	return true;
}

/** Reads an ipv6 address, or an ipv4 one, which becomes `::ffff:a.b.c.d`. */
export function readIpv6(input: ByteReader, target: Uint8Array): boolean {
	const { bytes, end } = input;
	let value = 0;
	let digits = 0;
	const leadingZero = input.peek() === 48;
	for (; input.position < end && digits < 4; digits++) {
		const byte = bytes[input.position]!;
		if (byte === 58 || byte === 46) break;
		const digit = hexDigit(byte);
		if (digit < 0) return false;
		value = value * 16 + digit;
		input.position++;
	}
	const next = input.peek();
	if (next === 58) {
		if (digits === 0) return readIpv6Groups(input, target);
		input.position++;
		return readIpv6Groups(input, target, value);
	}
	if (next !== 46 || digits === 0 || digits > 3 || (leadingZero && digits > 1)) return false;
	const text = value.toString(16);
	if (!/^\d+$/.test(text)) return false;
	input.position++;
	const address = readIpv4(input, Number(text));
	if (address === undefined) return false;
	target.fill(0);
	target[10] = 255;
	target[11] = 255;
	for (let i = 0; i < 4; i++) target[12 + i] = address / 2 ** (24 - 8 * i);
	return true;
}

const address = new Uint8Array(16);

export class Ipv6Serialization extends FixedBytesSerialization implements QuotedValue {
	readonly label = "ipv6";

	constructor(type: Ipv6Type) {
		super(type, 16);
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter): void {
		const quote = quoteOf(mode);
		if (quote !== 0) output.u8(quote);
		writeIpv6Text(output, (column as ColumnFixedString).chars, row * 16);
		if (quote !== 0) output.u8(quote);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		if (mode === "raw") return this.parseRaw(input, output, settings, strict);
		return parseQuotedValue(this, mode, input, output, settings, strict);
	}

	parseValue(input: ByteReader, output: ColumnBuilder, _settings: FormatSettings, strict: boolean): boolean {
		if (!readIpv6(input, address)) {
			if (strict) throw new DbError("CANNOT_PARSE_IPV6", `Cannot parse IPv6 ${nextBytes(input, input.remaining)}`);
			return false;
		}
		(output as FixedStringBuilder).appendBytes(address);
		return true;
	}
}

/** Text of an ipv6 address given as a byte string. */
export function ipv6Text(value: string): string {
	const output = new ByteWriter(48);
	writeIpv6Text(output, stringToBytes(value), 0);
	return output.toString();
}
