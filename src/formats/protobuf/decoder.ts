import type { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";

/** Reads messages of Protobuf: the numbers of their fields, and the bytes of the values. */

/** How a value stands behind the number of its field. */
export const WIRE = { varint: 0, bits64: 1, sized: 2, groupStart: 3, groupEnd: 4, bits32: 5 } as const;

/** Ends that are not known as a place yet. All places are greater. */
const endOfVarint = -1;
const endOfGroup = -2;
const endOfFile = -3;

export class ProtobufDecoder {
	bytes: Uint8Array;
	position = 0;
	/** The words of the integer that was read last. */
	low = 0;
	high = 0;
	/** For callers: the float that was read last. */
	value = 0;
	#view: DataView;
	/** The end of the input. */
	#end = 0;
	#hasLengths = false;
	#messageEnd = 0;
	/** Ends of the messages around the one that is being read. */
	readonly #outerEnds: number[] = [];
	#isInMessage = false;
	#field = 0;
	#fieldEnd = 0;
	/** The field has more values that stand together. */
	#hasMore = false;

	constructor(bytes = new Uint8Array(0)) {
		this.bytes = bytes;
		this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.#end = bytes.length;
	}

	/** Goes on where a reader is. */
	follow({ bytes, position, end }: ByteReader): void {
		if (bytes !== this.bytes) {
			this.bytes = bytes;
			this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		}
		this.position = position;
		this.#end = end;
	}

	get atEnd(): boolean {
		return this.position >= this.#end;
	}

	/** Fails because the bytes are no message, or one of another schema. */
	refuse(hasLengths = this.#hasLengths): never {
		const hint = " Please note that Protobuf stream is length-delimited: every message is prefixed by its length in varint.";
		throw new DbError(
			"UNKNOWN_PROTOBUF_FORMAT",
			`Protobuf messages are corrupted or don't match the provided schema.${hasLengths ? hint : ""}`,
		);
	}

	#byte(): number {
		if (this.position >= this.#end) throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof");
		return this.bytes[this.position++]!;
	}

	#need(count: number): void {
		const there = this.#end - this.position;
		if (count > there) {
			throw new DbError("CANNOT_READ_ALL_DATA", `Cannot read all data. Bytes read: ${there}. Bytes expected: ${count}.`);
		}
	}

	#ignore(count: number): void {
		if (this.position + count > this.#end) {
			this.position = this.#end;
			throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof");
		}
		this.position += count;
	}

	/** Puts the next integer into {@link low} and {@link high}. */
	#varint(): void {
		const { bytes, position } = this;
		// Most integers are short, and most bytes are not the last ones.
		if (position + 4 < this.#end) {
			const a = bytes[position]!;
			if (a < 128) {
				this.position = position + 1;
				this.low = a;
				this.high = 0;
				return;
			}
			const b = bytes[position + 1]!;
			if (b < 128) {
				this.position = position + 2;
				this.low = (a & 127) | (b << 7);
				this.high = 0;
				return;
			}
			const c = bytes[position + 2]!;
			if (c < 128) {
				this.position = position + 3;
				this.low = (a & 127) | ((b & 127) << 7) | (c << 14);
				this.high = 0;
				return;
			}
		}
		this.#longVarint();
	}

	#longVarint(): void {
		let low = 0;
		let high = 0;
		for (let shift = 0; shift < 63; shift += 7) {
			const byte = this.#byte();
			const bits = byte & 127;
			if (shift < 28) low |= bits << shift;
			else if (shift === 28) {
				low |= bits << 28;
				high = bits >>> 4;
			} else high |= bits << (shift - 32);
			if (byte < 128) {
				this.low = low;
				this.high = high;
				return;
			}
		}
		if (this.#byte() !== 1) this.refuse();
		this.low = low;
		this.high = high | -0x80000000;
	}

	#skipVarint(): void {
		for (let i = 0; i < 9; i++) if (this.#byte() < 128) return;
		if (this.#byte() !== 1) this.refuse();
	}

	/** An integer of 64 bits as the length of something. */
	#length(): number {
		this.#varint();
		return this.high * 4294967296 + (this.low >>> 0);
	}

	/** Takes an integer that is no part of a message, with its sign in the lowest bit. */
	signedVarint(): number {
		this.#varint();
		this.#dropZigZag();
		return this.high * 4294967296 + (this.low >>> 0);
	}

	/** Begins a message, which ends with the input if it has no length. */
	startMessage(hasLength: boolean): void {
		this.#hasLengths = hasLength;
		this.resumeMessage(hasLength ? this.sizeOfNext() : endOfFile - this.position);
	}

	/** The length that stands before a message. */
	sizeOfNext(): number {
		this.#hasLengths = true;
		return this.#length();
	}

	/** Goes on in a message of which `size` bytes are left, and that is not in another one. */
	resumeMessage(size: number): void {
		this.#messageEnd = this.position + size;
		this.#outerEnds.length = 0;
		this.#isInMessage = true;
		this.#hasMore = false;
		this.#fieldEnd = this.position;
	}

	/** Goes to the end of the message, from wherever in it. */
	endMessage(ignoresErrors = false): void {
		if (!this.#isInMessage) return;
		const end = this.#outerEnds[0] ?? this.#messageEnd;
		if (end === endOfFile) this.position = this.#end;
		else if (this.position < end) this.#ignore(end - this.position);
		else if (this.position > end) {
			if (!ignoresErrors) this.refuse();
			this.position = end;
		}
		this.#isInMessage = false;
		this.#outerEnds.length = 0;
	}

	startNested(): void {
		if (this.position > this.#fieldEnd && this.#fieldEnd !== endOfGroup) this.refuse();
		this.#outerEnds.push(this.#messageEnd);
		this.#messageEnd = this.#fieldEnd;
		this.#hasMore = false;
		this.#fieldEnd = this.position;
	}

	endNested(): void {
		const end = this.#messageEnd;
		if (this.position !== end) {
			if (end === endOfGroup) this.#skipGroup();
			else if (this.position < end) this.#ignore(end - this.position);
			else this.refuse();
		}
		this.#messageEnd = this.#outerEnds.pop()!;
		this.#hasMore = false;
		this.#fieldEnd = this.position;
	}

	/** Goes on to the next field, and gives its number; 0 if the message is over. */
	nextField(): number {
		if (this.#hasMore) {
			this.#hasMore = false;
			return this.#field;
		}
		const { position } = this;
		const fieldEnd = this.#fieldEnd;
		if (fieldEnd !== position) {
			if (fieldEnd === endOfVarint) this.#skipVarint();
			else if (fieldEnd === endOfGroup) this.#skipGroup();
			else if (position < fieldEnd) this.#ignore(fieldEnd - position);
			else this.refuse();
			this.#fieldEnd = this.position;
		}
		const messageEnd = this.#messageEnd;
		if (messageEnd === endOfFile) {
			if (this.atEnd) {
				this.#messageEnd = this.position;
				return 0;
			}
		} else if (messageEnd !== endOfGroup && this.position >= messageEnd) return 0;
		this.#varint();
		if (this.high !== 0) this.refuse();
		const key = this.low;
		const field = key >>> 3;
		this.#field = field;
		switch (key & 7) {
			case WIRE.varint:
				this.#fieldEnd = endOfVarint;
				return field;
			case WIRE.bits64:
				this.#fieldEnd = this.position + 8;
				return field;
			case WIRE.sized: {
				const length = this.#length();
				this.#fieldEnd = this.position + length;
				return field;
			}
			case WIRE.groupStart:
				this.#fieldEnd = endOfGroup;
				return field;
			case WIRE.groupEnd:
				if (messageEnd !== endOfGroup) this.refuse();
				this.#messageEnd = this.position;
				this.#fieldEnd = this.position;
				return 0;
			case WIRE.bits32:
				this.#fieldEnd = this.position + 4;
				return field;
			default:
				return this.refuse();
		}
	}

	/** Goes on to the next value of a field whose values stand together, if there is one. */
	takeNext(): boolean {
		const { position } = this;
		const isThere = this.#hasMore && position < this.#fieldEnd;
		if (isThere) this.#hasMore = false;
		return isThere;
	}

	/** Reads an integer into {@link low} and {@link high}. */
	integer(): void {
		this.#varint();
		const end = this.#fieldEnd;
		if (end === endOfVarint) this.#fieldEnd = this.position;
		else if (this.position < end) this.#hasMore = true;
		else if (this.position > end) this.refuse();
	}

	/** Reads an integer whose sign stands in its lowest bit. */
	zigZag(): void {
		this.integer();
		this.#dropZigZag();
	}

	#dropZigZag(): void {
		const { low, high } = this;
		const sign = -(low & 1);
		this.low = ((low >>> 1) | (high << 31)) ^ sign;
		this.high = (high >>> 1) ^ sign;
	}

	/** Takes a value of a fixed size, and gives the place where it begins. */
	#fixed(size: number): number {
		const { position } = this;
		if (position + size > this.#fieldEnd) this.refuse();
		this.#need(size);
		this.position = position + size;
		if (this.position < this.#fieldEnd) this.#hasMore = true;
		return position;
	}

	fixed32(): void {
		this.low = this.#view.getInt32(this.#fixed(4), true);
		this.high = 0;
	}

	signedFixed32(): void {
		this.low = this.#view.getInt32(this.#fixed(4), true);
		this.high = this.low >> 31;
	}

	fixed64(): void {
		const at = this.#fixed(8);
		this.low = this.#view.getInt32(at, true);
		this.high = this.#view.getInt32(at + 4, true);
	}

	float(): number {
		return this.#view.getFloat32(this.#fixed(4), true);
	}

	double(): number {
		return this.#view.getFloat64(this.#fixed(8), true);
	}

	/** Takes the bytes of a text, and gives the place where they begin. */
	text(): number {
		const { position } = this;
		const end = this.#fieldEnd;
		if (position > end) this.refuse();
		this.#need(end - position);
		this.position = end;
		return position;
	}

	#skipGroup(): void {
		for (let level = 1; level > 0; ) {
			this.#varint();
			switch (this.low & 7) {
				case WIRE.varint:
					this.#skipVarint();
					break;
				case WIRE.bits64:
					this.#ignore(8);
					break;
				case WIRE.sized:
					this.#ignore(this.#length());
					break;
				case WIRE.groupStart:
					level++;
					break;
				case WIRE.groupEnd:
					level--;
					break;
				case WIRE.bits32:
					this.#ignore(4);
					break;
				default:
					this.refuse();
			}
		}
	}
}
