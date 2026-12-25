import { op, type Program, wordBytes } from "./program.ts";
import { place } from "./syntax.ts";

/** All that a search can be in the middle of: instructions that wait for a byte or a place, the best ones first. */
interface State {
	readonly ids: Uint32Array;
	/** Places that are known from the byte before; only set if an instruction waits for a place. */
	readonly context: number;
	readonly waits: boolean;
}

/** Bit of a context: the byte before belongs to a word. */
const AFTER_WORD = 64;

/** Entries of the table: the start of the row of the next state, or one of these. */
const UNKNOWN = -1;
const DEAD = -2;
/** A match ends in front of the byte, and no other can follow. */
const MATCH_AND_DEAD = -3;
/** A match ends in front of the byte; the row of the next state is this number minus the entry. */
const MATCH = -4;

/** The number of entries that a table may have before it is made anew. */
const MOST_ENTRIES = 1 << 20;
const MOST_IDS = 1 << 21;

/** Stands for the end of the text. */
const END = -1;

/** A set of instructions that remembers the order in which they came. */
class Queue {
	readonly ids: Uint32Array;
	readonly #marks: Uint32Array;
	#mark = 1;
	size = 0;

	constructor(size: number) {
		this.ids = new Uint32Array(size);
		this.#marks = new Uint32Array(size);
	}

	clear(): void {
		this.size = 0;
		this.#mark++;
	}

	/** False if the instruction has been here since the last {@link clear}. */
	visit(id: number): boolean {
		if (this.#marks[id] === this.#mark) return false;
		this.#marks[id] = this.#mark;
		return true;
	}

	push(id: number): void {
		this.ids[this.size++] = id;
	}
}

/**
 * Runs a program over bytes with one step in a table for each byte. States are made when they are first needed, so the time is linear in the length
 * of the text whatever the expression is.
 */
export class Dfa {
	readonly #program: Program;
	/** Looks for the longest match rather than for the first in the order of the expression. */
	readonly #longest: boolean;
	readonly #width: number;
	#table: Int32Array;
	#states: State[] = [];
	#byKey = new Map<string, number>();
	#starts = new Map<number, number>();
	#idCount = 0;
	#queue: Queue;
	#next: Queue;
	readonly #stack: Uint32Array;

	constructor(program: Program, longest: boolean) {
		this.#program = program;
		this.#longest = longest;
		this.#width = program.classCount + 1;
		this.#table = new Int32Array(this.#width * 16).fill(UNKNOWN);
		this.#queue = new Queue(program.size);
		this.#next = new Queue(program.size);
		this.#stack = new Uint32Array(2 * program.size + 1);
	}

	/**
	 * Gives the end of the first match in `chars[from, end)`, or -1. With `anyEnd` it gives the first place where it is known that there is a match.
	 * `textStart` is where the text starts that `from` is a part of, for `^` and `\b`.
	 */
	findEnd(chars: Uint8Array, textStart: number, from: number, end: number, fixed: boolean, anyEnd: boolean): number {
		const { classes, classCount } = this.#program;
		let row = this.#start(from === textStart ? END : chars[from - 1]!, fixed);
		let table = this.#table;
		let found = -1;
		for (let at = from; at < end; at++) {
			const byte = chars[at]!;
			let entry = table[row + classes[byte]!]!;
			if (entry >= 0) {
				row = entry;
				continue;
			}
			if (entry === UNKNOWN) {
				entry = this.#step(row, byte);
				table = this.#table;
				if (entry >= 0) {
					row = entry;
					continue;
				}
			}
			if (entry === DEAD) return found;
			found = at;
			if (anyEnd || entry === MATCH_AND_DEAD) return found;
			row = MATCH - entry;
		}
		let entry = table[row + classCount]!;
		if (entry === UNKNOWN) entry = this.#step(row, END);
		return entry <= MATCH_AND_DEAD ? end : found;
	}

	/** For a program that reads backwards: gives the first start of a match that ends at `end` and is not in front of `from`. */
	findStart(chars: Uint8Array, textStart: number, textEnd: number, from: number, end: number): number {
		const { classes, classCount } = this.#program;
		let row = this.#start(end === textEnd ? END : chars[end]!, true);
		let table = this.#table;
		let found = -1;
		for (let at = end - 1; at >= from; at--) {
			const byte = chars[at]!;
			let entry = table[row + classes[byte]!]!;
			if (entry === UNKNOWN) {
				entry = this.#step(row, byte);
				table = this.#table;
			}
			if (entry >= 0) {
				row = entry;
				continue;
			}
			if (entry === DEAD) return found;
			found = at + 1;
			if (entry === MATCH_AND_DEAD) return found;
			row = MATCH - entry;
		}
		const last = from === textStart ? END : chars[from - 1]!;
		let entry = table[row + (last === END ? classCount : classes[last]!)]!;
		if (entry === UNKNOWN) entry = this.#step(row, last);
		return entry <= MATCH_AND_DEAD ? from : found;
	}

	#contextAfter(byte: number): number {
		if (byte === END) return place.beginLine | place.beginText;
		return (byte === 10 ? place.beginLine : 0) | (wordBytes[byte] ? AFTER_WORD : 0);
	}

	/** The row of the state at the start of a search behind `byte`. */
	#start(byte: number, fixed: boolean): number {
		const context = this.#contextAfter(byte);
		const key = context * 2 + (fixed ? 1 : 0);
		const known = this.#starts.get(key);
		if (known !== undefined) return known;
		this.#queue.clear();
		this.#follow(this.#queue, fixed ? this.#program.start : this.#program.searchStart, context);
		// The state is wanted even if nothing can match.
		const row = this.#rowOf(this.#queue, context);
		this.#starts.set(key, row);
		return row;
	}

	/** Adds an instruction and all that can be reached from it without reading a byte. `places` are the places that are known to be there. */
	#follow(queue: Queue, first: number, places: number): void {
		const { ops, out, other, low } = this.#program;
		const stack = this.#stack;
		let size = 0;
		stack[size++] = first;
		while (size > 0) {
			const id = stack[--size]!;
			if (!queue.visit(id)) continue;
			switch (ops[id]) {
				case op.byte:
				case op.match:
					queue.push(id);
					break;
				case op.either:
					stack[size++] = other[id]!;
					stack[size++] = out[id]!;
					break;
				case op.save:
					stack[size++] = out[id]!;
					break;
				case op.place: {
					const wanted = low[id]!;
					if (places & wanted) stack[size++] = out[id]!;
					// What comes next is not known yet, but what was before is.
					else if (!(wanted & (place.beginLine | place.beginText))) queue.push(id);
				}
			}
		}
	}

	/** Works out the entry of the table for a byte. */
	#step(row: number, byte: number): number {
		const { ops, low, high, out, classes, classCount } = this.#program;
		const { ids: waiting, context, waits } = this.#states[row / this.#width]!;
		let ids = waiting;
		let count = waiting.length;
		if (waits) {
			let places = context & ~AFTER_WORD;
			if (byte === 10 || byte === END) places |= place.endLine;
			if (byte === END) places |= place.endText;
			const isWord = byte !== END && wordBytes[byte] === 1;
			places |= isWord === ((context & AFTER_WORD) !== 0) ? place.noWordBoundary : place.wordBoundary;
			const queue = this.#queue;
			queue.clear();
			for (const id of waiting) this.#follow(queue, id, places);
			ids = queue.ids;
			count = queue.size;
		}
		const next = this.#next;
		next.clear();
		const after = byte === END ? 0 : this.#contextAfter(byte);
		let isMatch = false;
		for (let i = 0; i < count; i++) {
			const id = ids[i]!;
			if (ops[id] === op.match) {
				isMatch = true;
				if (!this.#longest) break;
			} else if (ops[id] === op.byte && byte >= low[id]! && byte <= high[id]!) this.#follow(next, out[id]!, after);
		}
		const states = this.#states;
		const nextRow = next.size === 0 ? DEAD : this.#rowOf(next, after);
		const entry = isMatch ? (nextRow === DEAD ? MATCH_AND_DEAD : MATCH - nextRow) : nextRow;
		// The states may have been thrown away meanwhile.
		if (states === this.#states) this.#table[row + (byte === END ? classCount : classes[byte]!)] = entry;
		return entry;
	}

	/** The row of the state that a queue stands for. */
	#rowOf(queue: Queue, context: number): number {
		const { ops } = this.#program;
		let size = 0;
		let waits = false;
		while (size < queue.size) {
			const kind = ops[queue.ids[size++]!];
			if (kind === op.place) waits = true;
			// What comes behind a match in the order of the expression is of no use any more.
			else if (kind === op.match && !this.#longest) break;
		}
		const ids = queue.ids.slice(0, size);
		if (this.#longest) ids.sort();
		const known = waits ? context : 0;
		const key = `${known} ${ids.join()}`;
		const index = this.#byKey.get(key);
		if (index !== undefined) return index * this.#width;
		if ((this.#states.length + 1) * this.#width > MOST_ENTRIES || this.#idCount > MOST_IDS) this.#reset();
		const row = this.#states.length * this.#width;
		if (row + this.#width > this.#table.length) {
			const table = new Int32Array(this.#table.length * 2).fill(UNKNOWN);
			table.set(this.#table);
			this.#table = table;
		}
		this.#byKey.set(key, this.#states.length);
		this.#states.push({ ids, context: known, waits });
		this.#idCount += size;
		return row;
	}

	#reset(): void {
		this.#states = [];
		this.#byKey = new Map();
		this.#starts = new Map();
		this.#idCount = 0;
		this.#table.fill(UNKNOWN);
	}
}
