import { ByteWriter } from "../../common/bytes.ts";
import { crc32, crc32c } from "../../common/hash/crc.ts";
import { BigEndianReader, BigEndianWriter } from "../big-endian.ts";
import { compressRecords, decompressRecords } from "./compression.ts";
import { KafkaError } from "./errors.ts";

/** Batches of messages as they are sent and kept: the format since Kafka 0.11, and for reading the two older ones as well. */

/** Messages of one batch. They share the memory of the batch. */
export interface Messages {
	readonly bytes: Uint8Array;
	readonly count: number;
	readonly offsets: Float64Array;
	/** Milliseconds since 1970, or -1. */
	readonly times: Float64Array;
	/** Whether the time is that of the producer or that of the broker. Old messages have none. */
	readonly timeKind: "none" | "create" | "append";
	/** Start and end of each key; both are -1 if there is none. */
	readonly keys: Int32Array;
	/** The same for what is in the messages. */
	readonly values: Int32Array;
	/** Where the headers of each message start, with their number first; -1 if there are none. */
	readonly headers: Int32Array;
}

/** Some of the messages of a batch, from `start` up to `end`. */
export interface MessageRange {
	readonly messages: Messages;
	readonly start: number;
	readonly end: number;
}

export interface RecordsRead {
	readonly batches: readonly Messages[];
	/** The offset to go on with. */
	readonly next: number;
	/** The bytes end before the first batch does, so that more of them have to be asked for. */
	readonly isCut: boolean;
}

/** A producer whose transaction failed, and the offset from which on its records do not count. */
export interface AbortedTransaction {
	readonly producerId: number;
	readonly firstOffset: number;
}

export interface MessageHeader {
	readonly name: Uint8Array;
	readonly value: Uint8Array | undefined;
}

/** Bytes of a batch before its records. */
const headerSize = 61;
/** Bytes that all formats start with: offset, length, epoch or checksum, and the version of the format. */
const commonSize = 17;

/** Reads whole numbers that take fewer bytes the smaller they are. */
class VarReader {
	readonly bytes: Uint8Array;
	at: number;

	constructor(bytes: Uint8Array, at = 0) {
		this.bytes = bytes;
		this.at = at;
	}

	/** Up to 32 bits, with the sign in the lowest one. */
	int(): number {
		const { bytes } = this;
		let byte = bytes[this.at++]!;
		if (byte < 128) return (byte >>> 1) ^ -(byte & 1);
		let value = byte & 127;
		for (let shift = 7; byte >= 128; shift += 7) {
			byte = bytes[this.at++] ?? 0;
			value |= (byte & 127) << shift;
		}
		return (value >>> 1) ^ -(value & 1);
	}

	/** Up to 64 bits, exact up to 2^53. */
	long(): number {
		let value = 0;
		for (let factor = 1; ; factor *= 128) {
			const byte = this.bytes[this.at++] ?? 0;
			value += (byte & 127) * factor;
			if (byte < 128) break;
		}
		return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
	}
}

/** Reads what a broker has sent, beginning with the message `from`. */
export function readRecords(
	bytes: Uint8Array,
	from: number,
	{ checksCrc = false, aborted = [] }: { readonly checksCrc?: boolean; readonly aborted?: readonly AbortedTransaction[] } = {},
): RecordsRead {
	const input = new BigEndianReader(bytes);
	const batches: Messages[] = [];
	const failed = new Set<number>();
	const waiting = [...aborted].sort((a, b) => a.firstOffset - b.firstOffset);
	let next = from;
	let isCut = false;
	while (input.remaining >= commonSize) {
		const start = input.position;
		const baseOffset = input.int64();
		const size = input.int32();
		if (input.remaining < size) {
			isCut = batches.length === 0 && next === from;
			break;
		}
		const end = input.position + size;
		const magic = bytes[start + 16]!;
		if (magic < 2) {
			batches.push(...readLegacy(bytes, start, end, next, checksCrc));
			next = Math.max(next, baseOffset + 1);
			input.position = end;
			continue;
		}
		if (checksCrc && crc32c(bytes, start + 21, end) >>> 0 !== readUint32(bytes, start + 17)) {
			throw new KafkaError("_BAD_MSG", `MessageSet at offset ${baseOffset} failed CRC32C check`);
		}
		input.position = start + 21;
		const attributes = input.i16();
		const lastOffset = baseOffset + input.int32();
		const firstTime = input.int64();
		const lastTime = input.int64();
		const producerId = input.int64();
		input.position += 6;
		const count = input.int32();
		while (waiting.length > 0 && waiting[0]!.firstOffset <= lastOffset) failed.add(waiting.shift()!.producerId);
		const isTransactional = (attributes & 16) !== 0;
		const isControl = (attributes & 32) !== 0;
		if (isControl) {
			// The mark at the end of a transaction. What follows belongs to a new one.
			if (isTransactional && isAbortMark(bytes.subarray(start + headerSize, end))) failed.delete(producerId);
		} else if (!(isTransactional && failed.has(producerId))) {
			const records = decompressRecords(attributes & 7, bytes.subarray(start + headerSize, end));
			// All records have the time of the broker if the topic wants that.
			const time = (attributes & 8) !== 0 ? lastTime : undefined;
			const messages = readBatch(records, count, baseOffset, firstTime, time, next);
			if (messages.count > 0) batches.push(messages);
		}
		next = Math.max(next, lastOffset + 1);
		input.position = end;
	}
	return { batches, next, isCut: isCut || (batches.length === 0 && next === from && input.remaining > 0) };
}

const readUint32 = (bytes: Uint8Array, at: number): number =>
	((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;

function isAbortMark(record: Uint8Array): boolean {
	const input = new VarReader(record);
	input.int();
	input.at++;
	input.long();
	input.int();
	const keySize = input.int();
	return keySize >= 4 && record[input.at + 3] === 0;
}

function readBatch(
	bytes: Uint8Array,
	count: number,
	baseOffset: number,
	firstTime: number,
	time: number | undefined,
	from: number,
): Messages {
	const input = new VarReader(bytes);
	const offsets = new Float64Array(count);
	const times = new Float64Array(count);
	const keys = new Int32Array(count * 2);
	const values = new Int32Array(count * 2);
	const headers = new Int32Array(count);
	let rows = 0;
	const span = (into: Int32Array): void => {
		const size = input.int();
		into[rows * 2] = size < 0 ? -1 : input.at;
		into[rows * 2 + 1] = size < 0 ? -1 : input.at + size;
		if (size > 0) input.at += size;
	};
	for (let i = 0; i < count; i++) {
		const size = input.int();
		const end = input.at + size;
		if (end > bytes.length) throw new KafkaError("_BAD_MSG");
		input.at++;
		const timeDelta = input.long();
		const offset = baseOffset + input.int();
		if (offset >= from) {
			offsets[rows] = offset;
			times[rows] = time ?? firstTime + timeDelta;
			span(keys);
			span(values);
			headers[rows] = bytes[input.at] === 0 ? -1 : input.at;
			rows++;
		}
		input.at = end;
	}
	const timeKind = time === undefined ? "create" : "append";
	if (rows === count) return { bytes, count, offsets, times, timeKind, keys, values, headers };
	return {
		bytes,
		timeKind,
		count: rows,
		offsets: offsets.subarray(0, rows),
		times: times.subarray(0, rows),
		keys: keys.subarray(0, rows * 2),
		values: values.subarray(0, rows * 2),
		headers: headers.subarray(0, rows),
	};
}

/** One message, for the old formats. */
const single = (
	bytes: Uint8Array,
	offset: number,
	time: number,
	timeKind: Messages["timeKind"],
	key: readonly number[],
	value: readonly number[],
): Messages => ({
	bytes,
	count: 1,
	offsets: Float64Array.of(offset),
	times: Float64Array.of(time),
	timeKind,
	keys: Int32Array.from(key),
	values: Int32Array.from(value),
	headers: Int32Array.of(-1),
});

/** Formats 0 and 1: each message has a header of its own, and a compressed one has others in it. */
function readLegacy(bytes: Uint8Array, start: number, end: number, from: number, checksCrc: boolean): Messages[] {
	const input = new BigEndianReader(bytes, start, end);
	const offset = input.int64();
	input.position += 4;
	const crc = input.int32() >>> 0;
	if (checksCrc && crc32(bytes, input.position, end) >>> 0 !== crc) {
		throw new KafkaError("_BAD_MSG", `Message at offset ${offset} failed CRC32 check`);
	}
	const magic = input.u8();
	const attributes = input.u8();
	const time = magic === 1 ? input.int64() : -1;
	const span = (): readonly [number, number] => {
		const size = input.int32();
		if (size < 0) return [-1, -1];
		input.position += size;
		return [input.position - size, input.position];
	};
	const key = span();
	const value = span();
	const codec = attributes & 7;
	const timeKind = magic === 0 ? "none" : (attributes & 8) !== 0 ? "append" : "create";
	if (codec === 0) return offset >= from ? [single(bytes, offset, time, timeKind, key, value)] : [];
	const inner = decompressRecords(codec, bytes.subarray(value[0], value[1]));
	let found: Messages[] = [];
	const parts = new BigEndianReader(inner);
	while (parts.remaining >= 12) {
		const place = parts.position;
		parts.position += 8;
		const size = parts.int32();
		if (parts.remaining < size) break;
		parts.position += size;
		found.push(...readLegacy(inner, place, parts.position, -1, checksCrc));
	}
	// In format 1 the numbers inside count from the first one, and the message around them has that of the last one.
	const shift = magic === 1 && found.length > 0 ? offset - found.at(-1)!.offsets[0]! : 0;
	for (const { offsets } of found) offsets[0]! += shift;
	if (timeKind === "append") found = found.map((message) => ({ ...message, times: Float64Array.of(time), timeKind }));
	return found.filter(({ offsets }) => offsets[0]! >= from);
}

/** The headers of a message, in their order. */
export function readHeaders({ bytes, headers }: Messages, row: number): MessageHeader[] {
	const start = headers[row]!;
	if (start < 0) return [];
	const input = new VarReader(bytes, start);
	const take = (): Uint8Array | undefined => {
		const size = input.int();
		if (size < 0) return undefined;
		input.at += size;
		return bytes.subarray(input.at - size, input.at);
	};
	return Array.from({ length: input.int() }, () => ({ name: take() ?? new Uint8Array(), value: take() }));
}

function writeVar(output: ByteWriter, value: number): void {
	let rest = value < 0 ? -2 * value - 1 : 2 * value;
	while (rest > 127) {
		output.u8((rest % 128) | 128);
		rest = Math.floor(rest / 128);
	}
	output.u8(rest);
}

export interface BatchOptions {
	readonly codec: number;
	readonly level: number;
	/** -1 if the producer has none, and so may write a message twice. */
	readonly producerId: number;
	readonly epoch: number;
	readonly sequence: number;
}

/** Messages that are waiting to be sent together to one partition. */
export class BatchBuilder {
	readonly #records = new ByteWriter(4096);
	readonly #record = new ByteWriter(64);
	#firstTime = 0;
	#lastTime = 0;
	count = 0;

	get size(): number {
		return this.#records.length + headerSize;
	}

	add(time: number, key: Uint8Array | undefined, value: Uint8Array | undefined, headers: readonly MessageHeader[] = []): void {
		if (this.count === 0) this.#firstTime = time;
		this.#lastTime = this.count === 0 ? time : Math.max(this.#lastTime, time);
		const head = this.#record;
		head.clear();
		head.u8(0);
		writeVar(head, time - this.#firstTime);
		writeVar(head, this.count);
		writeVar(head, key ? key.length : -1);
		if (key) head.append(key);
		writeVar(head, value ? value.length : -1);
		// The value goes straight to its place; what is behind it is made here.
		const middle = head.length;
		writeVar(head, headers.length);
		for (const header of headers) {
			writeVar(head, header.name.length);
			head.append(header.name);
			writeVar(head, header.value ? header.value.length : -1);
			if (header.value) head.append(header.value);
		}
		const records = this.#records;
		writeVar(records, head.length + (value?.length ?? 0));
		records.append(head.bytes.subarray(0, middle));
		if (value) records.append(value);
		records.append(head.bytes.subarray(middle, head.length));
		this.count++;
	}

	finish({ codec, level, producerId, epoch, sequence }: BatchOptions): Uint8Array {
		const plain = this.#records.view();
		const packed = compressRecords(codec, level, plain);
		// Not worth it if it does not get smaller.
		const isPacked = codec !== 0 && packed.length < plain.length;
		const records = isPacked ? packed : plain;
		const output = new BigEndianWriter(headerSize + records.length);
		output.int64(0);
		output.int32(headerSize - 12 + records.length);
		output.int32(-1);
		output.u8(2);
		output.int32(0);
		output.i16(isPacked ? codec : 0);
		output.int32(this.count - 1);
		output.int64(this.#firstTime);
		output.int64(this.#lastTime);
		output.int64(producerId);
		output.i16(epoch);
		output.int32(sequence);
		output.int32(this.count);
		output.append(records);
		output.setInt32(17, crc32c(output.bytes, 21, output.length));
		return output.view();
	}
}
