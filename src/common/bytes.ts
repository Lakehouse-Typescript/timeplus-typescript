import { bytesToString, writeString } from "./bstr.ts";
import { DbError } from "./errors.ts";

/** Up to so many bytes are copied one by one, which is faster than to ask for a copy of all. */
const FEW = 64;

/** Writes bytes one after the other into memory that grows. */
export class ByteWriter {
	bytes: Uint8Array;
	#view: DataView;
	length = 0;

	constructor(capacity = 256) {
		this.bytes = new Uint8Array(capacity);
		this.#view = new DataView(this.bytes.buffer);
	}

	/** Makes room for `extra` more bytes. */
	reserve(extra: number): void {
		const needed = this.length + extra;
		if (needed <= this.bytes.length) return;
		const grown = new Uint8Array(Math.max(needed, this.bytes.length * 2));
		grown.set(this.bytes.subarray(0, this.length));
		this.bytes = grown;
		this.#view = new DataView(grown.buffer);
	}

	u8(value: number): void {
		if (this.length === this.bytes.length) this.reserve(1);
		this.bytes[this.length++] = value;
	}

	u16(value: number): void {
		this.reserve(2);
		this.#view.setUint16(this.length, value, true);
		this.length += 2;
	}

	u32(value: number): void {
		this.reserve(4);
		this.#view.setUint32(this.length, value, true);
		this.length += 4;
	}

	i32(value: number): void {
		this.reserve(4);
		this.#view.setInt32(this.length, value, true);
		this.length += 4;
	}

	/** The low 64 bits of `value`, signed or not. */
	u64(value: bigint): void {
		this.reserve(8);
		this.#view.setBigUint64(this.length, value, true);
		this.length += 8;
	}

	/** 64 bits, given by the low and the high half. */
	words(low: number, high: number): void {
		this.reserve(8);
		this.#view.setInt32(this.length, low, true);
		this.#view.setInt32(this.length + 4, high, true);
		this.length += 8;
	}

	f32(value: number): void {
		this.reserve(4);
		this.#view.setFloat32(this.length, value, true);
		this.length += 4;
	}

	f64(value: number): void {
		this.reserve(8);
		this.#view.setFloat64(this.length, value, true);
		this.length += 8;
	}

	/** An integer in base 128, lowest digits first. */
	varUInt(value: number | bigint): void {
		this.reserve(10);
		if (typeof value === "bigint") {
			let rest = BigInt.asUintN(64, value);
			while (rest > 127n) {
				this.bytes[this.length++] = Number(rest & 127n) | 128;
				rest >>= 7n;
			}
			this.bytes[this.length++] = Number(rest);
			return;
		}
		let rest = value;
		while (rest > 127) {
			this.bytes[this.length++] = (rest % 128) | 128;
			rest = Math.floor(rest / 128);
		}
		this.bytes[this.length++] = rest;
	}

	/** Raw memory of a typed array. */
	raw(data: ArrayBufferView): void {
		this.append(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
	}

	append(bytes: Uint8Array): void {
		if (bytes.length <= FEW) {
			this.appendRange(bytes, 0, bytes.length);
			return;
		}
		this.reserve(bytes.length);
		this.bytes.set(bytes, this.length);
		this.length += bytes.length;
	}

	/** Bytes from the middle of others. */
	appendRange(bytes: Uint8Array, start: number, end: number): void {
		if (end - start > FEW) {
			this.append(bytes.subarray(start, end));
			return;
		}
		this.reserve(end - start);
		const target = this.bytes;
		let { length } = this;
		for (let i = start; i < end; i++) target[length++] = bytes[i]!;
		this.length = length;
	}

	/** A byte string without its length. */
	text(text: string): void {
		this.reserve(text.length);
		writeString(this.bytes, this.length, text);
		this.length += text.length;
	}

	/** A byte string after its length. */
	string(text: string): void {
		this.varUInt(text.length);
		this.text(text);
	}

	/** What was written, sharing memory until the next write. */
	view(): Uint8Array {
		return this.bytes.subarray(0, this.length);
	}

	/** A copy of what was written. */
	copy(): Uint8Array {
		return this.bytes.slice(0, this.length);
	}

	toString(): string {
		return bytesToString(this.bytes, 0, this.length);
	}

	clear(): void {
		this.length = 0;
	}
}

/** How Proton would have read the same bytes from a file: in buffers of one size after the other. */
export interface ReadBuffers {
	readonly size: number;
	/** The place of the first byte in the file. */
	readonly start: number;
	/** Where the file ends, if that is known already. */
	readonly end: number;
}

/** Reads bytes that are all in memory. */
export class ByteReader {
	bytes: Uint8Array;
	#view: DataView;
	position: number;
	/** Where the input ends. It can be moved, to read one piece of the bytes after the other. */
	end: number;
	/** Known only where errors depend on it. */
	buffers?: ReadBuffers;
	/** Gives the next piece of an input that comes in pieces. */
	more?: () => Uint8Array;

	constructor(bytes: Uint8Array, position = 0, end: number = bytes.length) {
		this.bytes = bytes;
		this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.position = position;
		this.end = end;
	}

	get atEnd(): boolean {
		return this.position >= this.end;
	}

	/** To be called where a piece of the input can end: goes on with the next one if it does. */
	turnOver(): void {
		if (!this.more || !this.atEnd) return;
		const bytes = this.more();
		this.bytes = bytes;
		this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.position = 0;
		this.end = bytes.length;
	}

	get remaining(): number {
		return this.end - this.position;
	}

	need(count: number): void {
		if (this.position + count > this.end) {
			throw new DbError("CANNOT_READ_ALL_DATA", `Cannot read all data. Bytes read: ${this.remaining}. Bytes expected: ${count}.`);
		}
	}

	/** The next byte without taking it, or -1 at the end. */
	peek(): number {
		return this.position < this.end ? this.bytes[this.position]! : -1;
	}

	u8(): number {
		if (this.position >= this.end) throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof");
		return this.bytes[this.position++]!;
	}

	u16(): number {
		this.need(2);
		const value = this.#view.getUint16(this.position, true);
		this.position += 2;
		return value;
	}

	u32(): number {
		this.need(4);
		const value = this.#view.getUint32(this.position, true);
		this.position += 4;
		return value;
	}

	i32(): number {
		return this.u32() | 0;
	}

	u64(): bigint {
		this.need(8);
		const value = this.#view.getBigUint64(this.position, true);
		this.position += 8;
		return value;
	}

	i64(): bigint {
		return BigInt.asIntN(64, this.u64());
	}

	f32(): number {
		this.need(4);
		const value = this.#view.getFloat32(this.position, true);
		this.position += 4;
		return value;
	}

	f64(): number {
		this.need(8);
		const value = this.#view.getFloat64(this.position, true);
		this.position += 8;
		return value;
	}

	/** An integer in base 128 that fits a JavaScript number. */
	varUInt(): number {
		let value = 0;
		let factor = 1;
		for (let i = 0; i < 10; i++) {
			const byte = this.u8();
			value += (byte & 127) * factor;
			if (byte < 128) return value;
			factor *= 128;
		}
		return value;
	}

	/** An integer in base 128 with all of its 64 bits. */
	varUInt64(): bigint {
		let value = 0n;
		for (let shift = 0n; shift < 70n; shift += 7n) {
			const byte = this.u8();
			value |= BigInt(byte & 127) << shift;
			if (byte < 128) break;
		}
		return BigInt.asUintN(64, value);
	}

	/** The next `count` bytes, sharing memory. */
	take(count: number): Uint8Array {
		this.need(count);
		const bytes = this.bytes.subarray(this.position, this.position + count);
		this.position += count;
		return bytes;
	}

	/** The next `count` bytes as a byte string. */
	text(count: number): string {
		this.need(count);
		const text = bytesToString(this.bytes, this.position, this.position + count);
		this.position += count;
		return text;
	}

	/** A byte string after its length. */
	string(): string {
		return this.text(this.varUInt());
	}

	/** Takes `text` if it comes next. */
	tryText(text: string): boolean {
		if (this.position + text.length > this.end) return false;
		for (let i = 0; i < text.length; i++) if (this.bytes[this.position + i] !== text.charCodeAt(i)) return false;
		this.position += text.length;
		return true;
	}

	skipWhitespace(): void {
		while (this.position < this.end) {
			const byte = this.bytes[this.position]!;
			if (byte === 32 || (byte >= 9 && byte <= 13)) this.position++;
			else break;
		}
	}
}
