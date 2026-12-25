import { ByteReader, ByteWriter } from "../common/bytes.ts";

/** Numbers with the highest byte first, as most protocols of other systems have them. */
export class BigEndianWriter extends ByteWriter {
	i16(value: number): void {
		this.reserve(2);
		this.bytes[this.length++] = value >> 8;
		this.bytes[this.length++] = value;
	}

	int32(value: number): void {
		this.reserve(4);
		this.setInt32(this.length, value);
		this.length += 4;
	}

	/** Writes over a place that was left for a number that comes out later. */
	setInt32(at: number, value: number): void {
		const { bytes } = this;
		bytes[at] = value >>> 24;
		bytes[at + 1] = value >>> 16;
		bytes[at + 2] = value >>> 8;
		bytes[at + 3] = value;
	}

	/** A whole number of 64 bits, exact up to 2^53. */
	int64(value: number): void {
		this.int32(Math.floor(value / 2 ** 32) | 0);
		this.int32(value | 0);
	}
}

export class BigEndianReader extends ByteReader {
	i16(): number {
		this.need(2);
		const { bytes, position } = this;
		this.position += 2;
		return ((bytes[position]! << 24) >> 16) | bytes[position + 1]!;
	}

	int32(): number {
		this.need(4);
		const { bytes, position } = this;
		this.position += 4;
		return (bytes[position]! << 24) | (bytes[position + 1]! << 16) | (bytes[position + 2]! << 8) | bytes[position + 3]!;
	}

	int64(): number {
		const high = this.int32();
		return high * 2 ** 32 + (this.int32() >>> 0);
	}
}
