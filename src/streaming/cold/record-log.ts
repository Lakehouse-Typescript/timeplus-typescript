import { ByteWriter } from "../../common/bytes.ts";

/** A file that is written at its end and read everywhere. */
export interface Tape {
	append(bytes: Uint8Array): void;
	read(offset: number, length: number): Uint8Array;
	close(): void;
}

/** Makes a file for about so many bytes. Gives nothing where there is no disk, so that all stays in memory. */
export type MakeTape = (bytes: number) => Tape | undefined;

/** The start of each record: its length, the hash of the key, when it was written, the length of the key; 32 bits each. */
export const HEADER = 16;

export function wordAt(bytes: Uint8Array, at: number): number {
	return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
}

function setWord(bytes: Uint8Array, at: number, value: number): void {
	for (let i = 0; i < 4; i++) bytes[at + i] = value >>> (8 * i);
}

/** An address is the number of the piece times this, plus the place in it. */
const SPAN = 2 ** 26;
/** So long a piece gets if it stays in memory. */
const IN_MEMORY = 2 ** 20;
/** So many bytes wait in memory before they go to a file. */
const BUFFER = 2 ** 18;
/** So much is read at once. */
const WINDOW = 2 ** 20;
/** For single records: so far apart they can be to be read together, and so many bytes are read when the length is not known. */
const GAP = 2 ** 12;
const GUESS = 2 ** 10;

interface Piece {
	readonly tape: Tape | undefined;
	/** What is not in the file yet; without a file all of it. */
	readonly rest: ByteWriter;
	size: number;
	/** Bytes of records that are still needed. */
	live: number;
	/** When its last record was written. */
	newest: number;
	/** Nothing is added any more. */
	isFull: boolean;
}

/**
 * Called with a record that begins at `at`, and its place in the list if there is one. The bytes can be used again after the call.
 * True ends the reading of a list after this record.
 */
export type UseRecord = (bytes: Uint8Array, at: number, address: number, index: number) => unknown;

/** Records one after the other, in several files so that those that nobody needs any more can go. */
export class RecordLog {
	readonly #make: MakeTape;
	readonly #pieces = new Map<number, Piece>();
	#last = -1;
	size = 0;
	live = 0;

	constructor(make: MakeTape) {
		this.#make = make;
	}

	#open(): Piece {
		let piece = this.#pieces.get(this.#last);
		if (!piece || piece.isFull) {
			piece = { tape: this.#make(SPAN), rest: new ByteWriter(4096), size: 0, live: 0, newest: 0, isFull: false };
			this.#pieces.set(++this.#last, piece);
		}
		return piece;
	}

	/** Adds a record with what `fill` writes. Returns its address. */
	write(hash: number, written: number, key: Uint8Array, fill: (output: ByteWriter) => void): number {
		const piece = this.#open();
		const { rest, tape } = piece;
		const start = rest.length;
		rest.u32(0);
		rest.u32(hash);
		rest.u32(written);
		rest.u32(key.length);
		rest.append(key);
		fill(rest);
		const length = rest.length - start;
		setWord(rest.bytes, start, length);
		const address = this.#last * SPAN + piece.size;
		piece.size += length;
		piece.live += length;
		if (written > piece.newest) piece.newest = written;
		this.size += length;
		this.live += length;
		if (piece.size >= (tape ? SPAN : IN_MEMORY)) piece.isFull = true;
		if (tape && (piece.isFull || rest.length >= BUFFER)) {
			tape.append(rest.view());
			rest.clear();
		}
		return address;
	}

	/** Notes that nobody needs a record any more. */
	drop(address: number, length: number): void {
		const piece = this.#pieces.get(Math.floor(address / SPAN));
		if (!piece) return;
		piece.live -= length;
		this.live -= length;
	}

	#read({ tape, rest, size }: Piece, offset: number, length: number): Uint8Array {
		const inFile = tape ? size - rest.length : 0;
		if (offset < inFile) return tape!.read(offset, Math.min(length, inFile - offset));
		return rest.bytes.subarray(offset - inFile, Math.min(offset - inFile + length, rest.length));
	}

	/**
	 * Reads records whose addresses are sorted, from the one at `start` on. Those in pieces that are gone are left out. Returns the place
	 * after the last one that was read.
	 */
	readEach(addresses: Float64Array, use: UseRecord, start = 0): number {
		let number = -1;
		let piece: Piece | undefined;
		let bytes: Uint8Array = new Uint8Array(0);
		let from = 0;
		for (let i = start; i < addresses.length; i++) {
			const address = addresses[i]!;
			const own = Math.floor(address / SPAN);
			if (own !== number) {
				number = own;
				piece = this.#pieces.get(own);
				bytes = new Uint8Array(0);
			}
			if (!piece) continue;
			const offset = address - own * SPAN;
			let at = offset - from;
			if (at < 0 || at + HEADER > bytes.length || at + wordAt(bytes, at) > bytes.length) {
				let last = i;
				while (
					last + 1 < addresses.length &&
					addresses[last + 1]! - addresses[last]! < GAP &&
					addresses[last + 1]! - address < WINDOW &&
					addresses[last + 1]! < (own + 1) * SPAN
				) {
					last++;
				}
				bytes = this.#read(piece, offset, addresses[last]! - address + GUESS);
				const length = wordAt(bytes, 0);
				if (length > bytes.length) bytes = this.#read(piece, offset, length);
				from = offset;
				at = 0;
			}
			if (use(bytes, at, address, i) === true) return i + 1;
		}
		return addresses.length;
	}

	/** The numbers of all pieces, the oldest first. */
	get pieces(): readonly number[] {
		return [...this.#pieces.keys()];
	}

	/** Reads some records of a piece from an offset on. Returns where to go on, or nothing at the end. */
	readFrom(number: number, from: number, use: UseRecord): number | undefined {
		const piece = this.#pieces.get(number);
		if (!piece || from >= piece.size) return undefined;
		let bytes = this.#read(piece, from, WINDOW);
		const length = wordAt(bytes, 0);
		if (length > bytes.length) bytes = this.#read(piece, from, length);
		let at = 0;
		while (at + HEADER <= bytes.length && at + wordAt(bytes, at) <= bytes.length) {
			use(bytes, at, number * SPAN + from + at, 0);
			at += wordAt(bytes, at);
		}
		return from + at;
	}

	/** Takes pieces away in which every record was written by some time. Returns whether there were any. */
	dropUpTo(isOver: (written: number) => boolean): boolean {
		let found = false;
		for (const [number, { isFull, newest }] of this.#pieces) {
			if (!isFull || !isOver(newest)) continue;
			this.remove(number);
			found = true;
		}
		return found;
	}

	has(address: number): boolean {
		return this.#pieces.has(Math.floor(address / SPAN));
	}

	remove(number: number): void {
		const piece = this.#pieces.get(number);
		if (!piece) return;
		this.#pieces.delete(number);
		this.size -= piece.size;
		this.live -= piece.live;
		piece.tape?.close();
	}

	/** The full piece with the smallest part of records that are needed, if it pays to write those anew. */
	get mostlyDead(): number | undefined {
		if (this.size < 2 * this.live + 4 * IN_MEMORY) return undefined;
		let found: number | undefined;
		let least = 0.5;
		for (const [number, { isFull, live, size }] of this.#pieces) {
			if (!isFull || live / size >= least) continue;
			least = live / size;
			found = number;
		}
		return found;
	}

	close(): void {
		for (const number of this.pieces) this.remove(number);
	}
}
