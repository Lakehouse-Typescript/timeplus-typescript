import { bytesToString, writeString } from "../common/bstr.ts";
import { type Kernels, kernels } from "../common/kernels/index.ts";
import { Column, type ColumnBuilder, type RowIndexes, type Value } from "./column.ts";

function compareBytes(a: Uint8Array, aStart: number, aEnd: number, b: Uint8Array, bStart: number, bEnd: number): number {
	const length = Math.min(aEnd - aStart, bEnd - bStart);
	for (let i = 0; i < length; i++) {
		const difference = a[aStart + i]! - b[bStart + i]!;
		if (difference !== 0) return difference < 0 ? -1 : 1;
	}
	return Math.sign(aEnd - aStart - (bEnd - bStart));
}

/** So many rows and more are gathered by a kernel, but not more than so many bytes. */
const LEAST_FOR_KERNEL = 64;
const MOST_FOR_KERNEL = 1 << 24;

/** Byte strings of any length. Row `i` is `chars[offsets[i], offsets[i + 1])`; the first offset need not be zero. */
export class ColumnString extends Column {
	readonly kind = "string";
	/** One more than there are rows. */
	readonly offsets: Uint32Array;
	readonly chars: Uint8Array;

	constructor(offsets: Uint32Array, chars: Uint8Array) {
		super();
		this.offsets = offsets;
		this.chars = chars;
	}

	static of(values: readonly string[]): ColumnString {
		const builder = new StringBuilder(values.length);
		for (const value of values) builder.append(value);
		return builder.finish();
	}

	get size(): number {
		return this.offsets.length - 1;
	}

	get(row: number): string {
		return bytesToString(this.chars, this.offsets[row]!, this.offsets[row + 1]!);
	}

	/** The bytes of a row, sharing memory. */
	bytesAt(row: number): Uint8Array {
		return this.chars.subarray(this.offsets[row]!, this.offsets[row + 1]!);
	}

	lengthAt(row: number): number {
		return this.offsets[row + 1]! - this.offsets[row]!;
	}

	slice(start: number, end: number): ColumnString {
		if (start === 0 && end === this.size) return this;
		return new ColumnString(this.offsets.subarray(start, end + 1), this.chars);
	}

	filter(mask: Uint8Array, count: number): ColumnString {
		if (count === mask.length) return this;
		const rows = new Uint32Array(count);
		let n = 0;
		for (let i = 0; i < mask.length; i++) if (mask[i] !== 0) rows[n++] = i;
		return this.gather(rows);
	}

	/** The first row many times. */
	repeat(count: number): ColumnString {
		const text = this.chars.subarray(this.offsets[0]!, this.offsets[1]!);
		const chars = new Uint8Array(text.length * count);
		if (count > 0) chars.set(text);
		for (let done = text.length; done > 0 && done < chars.length; done *= 2) chars.copyWithin(done, 0, Math.min(done, chars.length - done));
		const offsets = new Uint32Array(count + 1);
		for (let i = 1; i <= count; i++) offsets[i] = i * text.length;
		return new ColumnString(offsets, chars);
	}

	gather(rows: RowIndexes): ColumnString {
		const { offsets, chars } = this;
		const newOffsets = new Uint32Array(rows.length + 1);
		let total = 0;
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			if (row >= 0) total += offsets[row + 1]! - offsets[row]!;
			newOffsets[i + 1] = total;
		}
		const newChars = new Uint8Array(total);
		const read = offsets[this.size]! - offsets[0]!;
		// The kernel needs a copy of all texts, which has to pay off.
		if (rows.length >= LEAST_FOR_KERNEL && read <= Math.min(MOST_FOR_KERNEL, 2 * total) && total <= MOST_FOR_KERNEL) {
			const quick = kernels();
			if (quick) {
				this.#gatherInKernel(quick, rows, newChars);
				return new ColumnString(newOffsets, newChars);
			}
		}
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			if (row < 0) continue;
			let from = offsets[row]!;
			const end = offsets[row + 1]!;
			let to = newOffsets[i]!;
			if (end - from > 32) newChars.set(chars.subarray(from, end), to);
			else while (from < end) newChars[to++] = chars[from++]!;
		}
		return new ColumnString(newOffsets, newChars);
	}

	#gatherInKernel(quick: Kernels, rows: RowIndexes, target: Uint8Array): void {
		const { offsets, size } = this;
		const first = offsets[0]!;
		const chars = this.chars.subarray(first, offsets[size]!);
		const offsetsAt = 4 * rows.length;
		const charsAt = offsetsAt + 4 * (size + 1);
		const targetAt = charsAt + chars.length + 16;
		const memory = quick.bytes(targetAt + target.length + 16);
		memory.set(new Uint8Array(rows.buffer, rows.byteOffset, rows.byteLength));
		memory.set(new Uint8Array(offsets.buffer, offsets.byteOffset, 4 * (size + 1)), offsetsAt);
		memory.set(chars, charsAt);
		quick.run.texts_gather(0, rows.length, offsetsAt, charsAt - first, targetAt);
		target.set(memory.subarray(targetAt, targetAt + target.length));
	}

	compare(row: number, other: Column, otherRow: number): number {
		const b = other as ColumnString;
		return compareBytes(this.chars, this.offsets[row]!, this.offsets[row + 1]!, b.chars, b.offsets[otherRow]!, b.offsets[otherRow + 1]!);
	}

	isDefaultAt(row: number): boolean {
		return this.offsets[row] === this.offsets[row + 1];
	}

	/** Proton keeps a zero after each text, so a row takes 9 bytes more than its text. */
	byteSize(): number {
		return this.offsets[this.size]! - this.offsets[0]! + this.size * 9;
	}

	builder(capacity = 16): StringBuilder {
		return new StringBuilder(capacity);
	}
}

export class StringBuilder implements ColumnBuilder {
	offsets: Uint32Array;
	chars: Uint8Array;
	size = 0;

	constructor(capacity = 16, bytes = capacity * 8) {
		this.offsets = new Uint32Array(Math.max(capacity, 4) + 1);
		this.chars = new Uint8Array(Math.max(bytes, 32));
	}

	/** Makes room for one more row of `bytes` bytes and gives the place where they go. Fill it, then call {@link commit}. */
	reserve(bytes: number): number {
		const position = this.offsets[this.size]!;
		if (position + bytes > this.chars.length) {
			const grown = new Uint8Array(Math.max(position + bytes, this.chars.length * 2));
			grown.set(this.chars.subarray(0, position));
			this.chars = grown;
		}
		return position;
	}

	/** Ends the row that was started with {@link reserve}. */
	commit(end: number): void {
		if (this.size + 1 === this.offsets.length) this.#growRows(this.offsets.length * 2);
		this.offsets[++this.size] = end;
	}

	#growRows(length: number): void {
		const grown = new Uint32Array(length);
		grown.set(this.offsets);
		this.offsets = grown;
	}

	expect(columns: readonly Column[]): void {
		let bytes = this.offsets[this.size]!;
		for (const column of columns) if (column instanceof ColumnString) bytes += column.offsets[column.size]! - column.offsets[0]!;
		if (bytes <= this.chars.length) return;
		const chars = new Uint8Array(bytes);
		chars.set(this.chars.subarray(0, this.offsets[this.size]!));
		this.chars = chars;
	}

	append(value: Value): void {
		const text = value as string;
		const position = this.reserve(text.length);
		writeString(this.chars, position, text);
		this.commit(position + text.length);
	}

	/** Appends bytes `[start, end)` of `source` as one row. */
	appendBytes(source: Uint8Array, start = 0, end: number = source.length): void {
		const length = end - start;
		const position = this.reserve(length);
		if (length > 32) this.chars.set(source.subarray(start, end), position);
		else for (let i = 0; i < length; i++) this.chars[position + i] = source[start + i]!;
		this.commit(position + length);
	}

	appendDefault(): void {
		this.commit(this.offsets[this.size]!);
	}

	appendFrom(source: Column, row: number): void {
		const column = source as ColumnString;
		this.appendBytes(column.chars, column.offsets[row]!, column.offsets[row + 1]!);
	}

	appendRange(source: Column, start: number, end: number): void {
		const column = source as ColumnString;
		const from = column.offsets[start]!;
		const position = this.reserve(column.offsets[end]! - from);
		this.chars.set(column.chars.subarray(from, column.offsets[end]!), position);
		const { size } = this;
		if (size + end - start >= this.offsets.length) this.#growRows(Math.max(this.offsets.length * 2, size + end - start + 1));
		const { offsets } = this;
		for (let row = start; row < end; row++) offsets[size + 1 + row - start] = column.offsets[row + 1]! - from + position;
		this.size += end - start;
	}

	pop(count: number): void {
		this.size -= count;
	}

	finish(): ColumnString {
		const column = new ColumnString(this.offsets.subarray(0, this.size + 1), this.chars.subarray(0, this.offsets[this.size]!));
		this.offsets = new Uint32Array(5);
		this.chars = new Uint8Array(32);
		this.size = 0;
		return column;
	}
}

/** Byte strings of one fixed length, zero bytes at the end included. Also holds ipv6 values. */
export class ColumnFixedString extends Column {
	readonly kind = "fixed_string";
	readonly width: number;
	readonly chars: Uint8Array;

	constructor(width: number, chars: Uint8Array) {
		super();
		this.width = width;
		this.chars = chars;
	}

	get size(): number {
		return this.chars.length / this.width;
	}

	get(row: number): string {
		return bytesToString(this.chars, row * this.width, (row + 1) * this.width);
	}

	bytesAt(row: number): Uint8Array {
		return this.chars.subarray(row * this.width, (row + 1) * this.width);
	}

	slice(start: number, end: number): ColumnFixedString {
		return new ColumnFixedString(this.width, this.chars.subarray(start * this.width, end * this.width));
	}

	filter(mask: Uint8Array, count: number): ColumnFixedString {
		const result = new Uint8Array(count * this.width);
		let n = 0;
		for (let i = 0; i < mask.length; i++)
			if (mask[i] !== 0) for (let k = i * this.width; k < (i + 1) * this.width; k++) result[n++] = this.chars[k]!;
		return new ColumnFixedString(this.width, result);
	}

	gather(rows: RowIndexes): ColumnFixedString {
		const result = new Uint8Array(rows.length * this.width);
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			if (row >= 0) for (let k = 0; k < this.width; k++) result[i * this.width + k] = this.chars[row * this.width + k]!;
		}
		return new ColumnFixedString(this.width, result);
	}

	compare(row: number, other: Column, otherRow: number): number {
		const b = other as ColumnFixedString;
		return compareBytes(this.chars, row * this.width, (row + 1) * this.width, b.chars, otherRow * b.width, (otherRow + 1) * b.width);
	}

	isDefaultAt(row: number): boolean {
		for (let k = row * this.width; k < (row + 1) * this.width; k++) if (this.chars[k] !== 0) return false;
		return true;
	}

	/** The width of the texts is kept in 8 bytes. */
	byteSize(): number {
		return this.chars.length + 8;
	}

	builder(capacity = 16): FixedStringBuilder {
		return new FixedStringBuilder(this.width, capacity);
	}
}

export class FixedStringBuilder implements ColumnBuilder {
	readonly width: number;
	chars: Uint8Array;
	size = 0;

	constructor(width: number, capacity = 16) {
		this.width = width;
		this.chars = new Uint8Array(Math.max(capacity, 4) * width);
	}

	#reserve(extra: number): void {
		const needed = (this.size + extra) * this.width;
		if (needed <= this.chars.length) return;
		const grown = new Uint8Array(Math.max(needed, this.chars.length * 2));
		grown.set(this.chars.subarray(0, this.size * this.width));
		this.chars = grown;
	}

	/** Shorter strings are filled up with zero bytes. */
	append(value: Value): void {
		this.#reserve(1);
		const start = this.size * this.width;
		const text = value as string;
		writeString(this.chars, start, text);
		this.chars.fill(0, start + text.length, start + this.width);
		this.size++;
	}

	/** Appends bytes `[start, end)` of `source`, which must not be more than fit. */
	appendBytes(source: Uint8Array, start = 0, end: number = source.length): void {
		this.#reserve(1);
		const position = this.size * this.width;
		for (let i = start; i < end; i++) this.chars[position + i - start] = source[i]!;
		this.chars.fill(0, position + end - start, position + this.width);
		this.size++;
	}

	appendDefault(): void {
		this.#reserve(1);
		this.chars.fill(0, this.size * this.width, (this.size + 1) * this.width);
		this.size++;
	}

	appendFrom(source: Column, row: number): void {
		this.appendRange(source, row, row + 1);
	}

	appendRange(source: Column, start: number, end: number): void {
		this.#reserve(end - start);
		this.chars.set((source as ColumnFixedString).chars.subarray(start * this.width, end * this.width), this.size * this.width);
		this.size += end - start;
	}

	pop(count: number): void {
		this.size -= count;
	}

	finish(): ColumnFixedString {
		const column = new ColumnFixedString(this.width, this.chars.subarray(0, this.size * this.width));
		this.chars = new Uint8Array(4 * this.width);
		this.size = 0;
		return column;
	}
}

/** Numbers the different texts of a column in the order in which they come. Nulls are one more text. */
export function numberTexts({ offsets, chars, size }: ColumnString, nulls?: Uint8Array): { numbers: Uint32Array; firstRows: Uint32Array } {
	const numbers = new Uint32Array(size);
	let firstRows = new Uint32Array(64);
	let hashes = new Int32Array(64);
	/** Numbers plus 1, by the hash of the text. */
	let table = new Int32Array(256);
	let count = 0;
	let nullNumber = -1;

	const add = (row: number, hash: number): number => {
		if (count === firstRows.length) {
			const [rows, all] = [new Uint32Array(count * 2), new Int32Array(count * 2)];
			rows.set(firstRows);
			all.set(hashes);
			[firstRows, hashes] = [rows, all];
		}
		firstRows[count] = row;
		hashes[count] = hash;
		return count++;
	};
	const grow = (): void => {
		const mask = table.length * 2 - 1;
		table = new Int32Array(mask + 1);
		for (let i = 0; i < count; i++) {
			if (i === nullNumber) continue;
			let place = hashes[i]! & mask;
			while (table[place] !== 0) place = (place + 1) & mask;
			table[place] = i + 1;
		}
	};
	const isSame = (row: number, start: number, length: number): boolean => {
		const other = offsets[row]!;
		if (offsets[row + 1]! - other !== length) return false;
		for (let i = 0; i < length; i++) if (chars[other + i] !== chars[start + i]) return false;
		return true;
	};

	for (let row = 0; row < size; row++) {
		if (nulls && nulls[row] !== 0) {
			if (nullNumber < 0) nullNumber = add(row, 0);
			numbers[row] = nullNumber;
			continue;
		}
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		// Equal texts often follow each other.
		if (row > 0 && numbers[row - 1] !== nullNumber && isSame(row - 1, start, end - start)) {
			numbers[row] = numbers[row - 1]!;
			continue;
		}
		let hash = end - start;
		for (let i = start; i < end; i++) hash = Math.imul(hash ^ chars[i]!, 0x01000193);
		hash ^= hash >>> 15;
		const mask = table.length - 1;
		let place = hash & mask;
		let known = table[place]!;
		while (known !== 0 && (hashes[known - 1] !== hash || !isSame(firstRows[known - 1]!, start, end - start))) {
			place = (place + 1) & mask;
			known = table[place]!;
		}
		if (known === 0) {
			known = add(row, hash) + 1;
			table[place] = known;
			if (count * 2 > table.length) grow();
		}
		numbers[row] = known - 1;
	}
	return { numbers, firstRows: firstRows.slice(0, count) };
}
