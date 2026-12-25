import { type ByteReader, ByteWriter } from "../../common/bytes.ts";
import type { LogRecord } from "./record.ts";

/** Number of the first entry of a log. */
export const FIRST_SN = 1;
/** Stands for the entry that is added next. */
export const LATEST_SN = -1;
/** Stands for the oldest entry that is still there. */
export const EARLIEST_SN = -2;

/** One entry of a log: a record together with its place and its time. */
export interface LogEntry {
	/** Entries of a log are numbered without gaps. */
	readonly sn: number;
	/** Milliseconds since 1970 at which the entry was added. */
	readonly appendTime: number;
	readonly maxEventTime: number;
	readonly data: Uint8Array;
	/** Bytes that the entry takes in the file. */
	readonly size: number;
	/** What `data` says, if it was added a short time ago. */
	readonly record?: LogRecord | undefined;
}

const LENGTH_SIZE = 4;
const NORMAL_ENTRY = 0;

function writeVarInt(output: ByteWriter, value: number): void {
	output.varUInt(value >= 0 ? value * 2 : -value * 2 - 1);
}

function readVarInt(input: ByteReader): number {
	const value = input.varUInt();
	return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
}

/** The bytes of an entry in the file: its length without these four bytes, a few numbers and the data. */
export function encodeEntry(sn: number, appendTime: number, maxEventTime: number, data: Uint8Array): Uint8Array {
	const output = new ByteWriter(data.length + 48);
	output.u32(0);
	output.varUInt(0); // Checksum, which is not used.
	output.varUInt(0); // Version of the format.
	output.varUInt(0); // Correlation id.
	writeVarInt(output, maxEventTime);
	writeVarInt(output, appendTime);
	writeVarInt(output, sn);
	output.u8(NORMAL_ENTRY);
	output.varUInt(data.length);
	output.append(data);
	const { length } = output;
	output.length = 0;
	output.u32(length - LENGTH_SIZE);
	output.length = length;
	return output.view();
}

/** Bytes of the entry that starts at the position of `input`, or undefined if not all of it is there. */
export function entrySize(input: ByteReader): number | undefined {
	if (input.remaining < LENGTH_SIZE) return undefined;
	const size = LENGTH_SIZE + input.u32();
	input.position -= LENGTH_SIZE;
	return size <= input.remaining ? size : undefined;
}

/** Bytes of the entry that starts at the position of `input`, even if they are not all there. */
export function announcedSize(input: ByteReader): number | undefined {
	if (input.remaining < LENGTH_SIZE) return undefined;
	const size = LENGTH_SIZE + input.u32();
	input.position -= LENGTH_SIZE;
	return size;
}

/** Reads an entry that is there completely. */
export function readEntry(input: ByteReader): LogEntry {
	const start = input.position;
	const end = start + LENGTH_SIZE + input.u32();
	input.varUInt();
	input.varUInt();
	input.varUInt();
	const maxEventTime = readVarInt(input);
	const appendTime = readVarInt(input);
	const sn = readVarInt(input);
	input.u8();
	const data = input.take(input.varUInt());
	input.position = end;
	return { sn, appendTime, maxEventTime, data, size: end - start };
}
