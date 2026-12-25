import { type ByteString, bytesToString } from "../../common/bstr.ts";
import type { ByteReader } from "../../common/bytes.ts";
import { avroError } from "./errors.ts";

/** Decodes the values of Avro. Longs are left as two words of 32 bits. */
export class AvroDecoder {
	bytes: Uint8Array;
	position: number;
	end: number;
	/** The last long that was read. */
	low = 0;
	high = 0;
	#view: DataView;

	constructor(bytes: Uint8Array, position = 0, end: number = bytes.length) {
		this.bytes = bytes;
		this.position = position;
		this.end = end;
		this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	/** Goes on with other bytes. */
	feed(bytes: Uint8Array, position = 0, end: number = bytes.length): void {
		if (bytes !== this.bytes) {
			this.bytes = bytes;
			this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		}
		this.position = position;
		this.end = end;
	}

	/** Goes on with what an input has left. */
	follow(input: ByteReader): void {
		this.feed(input.bytes, input.position, input.end);
	}

	#skip(count: number): number {
		const { position } = this;
		if (count > this.end - position) {
			this.position = this.end;
			throw avroError("EOF reached");
		}
		this.position = position + count;
		return position;
	}

	bool(): boolean {
		const value = this.bytes[this.#skip(1)]!;
		if (value > 1) throw avroError("Invalid value for bool");
		return value === 1;
	}

	/** Reads a long into {@link low} and {@link high}. */
	long(): void {
		const { bytes, end } = this;
		let { position } = this;
		// Most are short.
		if (position < end && bytes[position]! < 128) {
			const byte = bytes[position]!;
			this.position = position + 1;
			this.high = -(byte & 1);
			this.low = (byte >>> 1) ^ this.high;
			return;
		}
		let low = 0;
		let high = 0;
		let shift = 0;
		for (;;) {
			if (shift >= 64) {
				this.position = position;
				throw avroError("Invalid Avro varint");
			}
			if (position >= end) {
				this.position = end;
				throw avroError("EOF reached");
			}
			const byte = bytes[position++]!;
			const part = byte & 127;
			if (shift < 32) {
				low |= part << shift;
				if (shift > 25) high |= part >>> (32 - shift);
			} else high |= part << (shift - 32);
			if (byte < 128) break;
			shift += 7;
		}
		this.position = position;
		const sign = -(low & 1);
		this.low = ((low >>> 1) | (high << 31)) ^ sign;
		this.high = (high >>> 1) ^ sign;
	}

	#text(): string {
		return String((BigInt(this.high) << 32n) | BigInt(this.low >>> 0));
	}

	int(): number {
		this.long();
		const { low } = this;
		if (this.high !== low >> 31) throw avroError(`Value out of range for Avro int: ${this.#text()}`);
		return low;
	}

	/** A long as a number, for counts and places; those that make no sense may lose digits. */
	count(): number {
		this.long();
		return this.high * 4294967296 + (this.low >>> 0);
	}

	/** The place of a symbol or a branch. */
	index(): number {
		const index = this.count();
		return index < 0 ? Number.POSITIVE_INFINITY : index;
	}

	/** The number of items in the next part of an array or a map; 0 at its end. */
	items(): number {
		const count = this.count();
		if (count >= 0) return count;
		this.long();
		return -count;
	}

	float(): number {
		return this.#view.getFloat32(this.#skip(4), true);
	}

	double(): number {
		return this.#view.getFloat64(this.#skip(8), true);
	}

	#length(): number {
		const length = this.int();
		if (length < 0) throw avroError(`Cannot have negative length: ${length}`);
		return length;
	}

	/** Goes over bytes and gives their start; they end at {@link position}. */
	text(): number {
		return this.#skip(this.#length());
	}

	/** The same for as many bytes as the type says. */
	fixed(size: number): number {
		return this.#skip(size);
	}

	/** What is not there is no error as long as nothing is read behind it. */
	skipFixed(size: number): void {
		this.position = Math.min(this.end, this.position + size);
	}

	skipText(): void {
		this.skipFixed(this.#length());
	}

	string(): ByteString {
		const start = this.text();
		return bytesToString(this.bytes, start, this.position);
	}

	/** Bytes that share memory with the input. */
	take(count: number): Uint8Array {
		const start = this.#skip(count);
		return this.bytes.subarray(start, this.position);
	}
}
