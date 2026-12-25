import { ByteWriter } from "../../common/bytes.ts";
import { WIRE } from "./decoder.ts";

/** Bytes that an integer needs. */
function sizeOfVarint(value: number): number {
	let size = 1;
	for (let rest = value; rest > 127; rest = Math.floor(rest / 128)) size++;
	return size;
}

/** Writes messages of Protobuf. */
export class ProtobufEncoder extends ByteWriter {
	/** The values of one field stand together, without its number. */
	#isPacked = false;

	/** A whole number that is not negative and has less than 32 bits. */
	varint(value: number): void {
		this.reserve(5);
		let rest = value;
		while (rest > 127) {
			this.bytes[this.length++] = (rest & 127) | 128;
			rest >>>= 7;
		}
		this.bytes[this.length++] = rest;
	}

	/** An integer of 64 bits, given as two words. */
	#words(low: number, high: number): void {
		if (high === 0) {
			this.varint(low >>> 0);
			return;
		}
		this.reserve(10);
		const { bytes } = this;
		let at = this.length;
		let rest = low;
		let more = high;
		while (more !== 0 || rest >>> 7 !== 0) {
			bytes[at++] = (rest & 127) | 128;
			rest = (rest >>> 7) | (more << 25);
			more >>>= 7;
		}
		bytes[at++] = rest;
		this.length = at;
	}

	#head(field: number, wire: number): void {
		if (!this.#isPacked) this.varint(((field << 3) | wire) >>> 0);
	}

	integer(field: number, low: number, high: number): void {
		this.#head(field, WIRE.varint);
		this.#words(low, high);
	}

	/** Puts the sign of an integer into its lowest bit. */
	zigZag(field: number, low: number, high: number): void {
		const sign = high >> 31;
		this.integer(field, (low << 1) ^ sign, ((high << 1) | (low >>> 31)) ^ sign);
	}

	fixed32(field: number, value: number): void {
		this.#head(field, WIRE.bits32);
		this.u32(value);
	}

	fixed64(field: number, low: number, high: number): void {
		this.#head(field, WIRE.bits64);
		this.u32(low);
		this.u32(high);
	}

	float(field: number, value: number): void {
		this.#head(field, WIRE.bits32);
		this.f32(value);
	}

	double(field: number, value: number): void {
		this.#head(field, WIRE.bits64);
		this.f64(value);
	}

	bytesField(field: number, bytes: Uint8Array, start: number, end: number): void {
		this.varint(((field << 3) | WIRE.sized) >>> 0);
		const size = end - start;
		this.varint(size);
		this.reserve(size);
		const { bytes: target, length: at } = this;
		if (size > 32) target.set(bytes.subarray(start, end), at);
		else for (let i = 0; i < size; i++) target[at + i] = bytes[start + i]!;
		this.length = at + size;
	}

	/** Begins something whose length has to stand before it. Gives a mark for {@link endSized}. */
	startSized(): number {
		this.u8(0);
		return this.length;
	}

	/** Puts the length before all that was written since the mark. */
	endSized(start: number): void {
		const size = this.length - start;
		const extra = sizeOfVarint(size) - 1;
		if (extra > 0) {
			// There is room for one byte only.
			this.reserve(extra);
			this.bytes.copyWithin(start + extra, start, this.length);
		}
		const { length } = this;
		this.length = start - 1;
		this.varint(size);
		this.length = length + extra;
	}

	/** Begins a message in a field, which is a group if `isGroup` says so. */
	startNested(field: number, isGroup: boolean): number {
		this.varint(((field << 3) | (isGroup ? WIRE.groupStart : WIRE.sized)) >>> 0);
		return isGroup ? this.length : this.startSized();
	}

	/** Ends a message in a field. An empty one is taken back from `before` on if `skipsEmpty` says so. */
	endNested(field: number, isGroup: boolean, start: number, before: number, skipsEmpty: boolean): void {
		if (skipsEmpty && this.length === start) this.length = before;
		else if (isGroup) this.varint(((field << 3) | WIRE.groupEnd) >>> 0);
		else this.endSized(start);
	}

	/** Begins the values of a field that stand together. */
	startPacked(field: number): number {
		const start = this.startNested(field, false);
		this.#isPacked = true;
		return start;
	}

	endPacked(field: number, start: number, before: number): void {
		this.#isPacked = false;
		this.endNested(field, false, start, before, true);
	}
}
