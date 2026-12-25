import { op, type Program, wordBytes } from "./program.ts";
import { place } from "./syntax.ts";

/** Above this number of bits the places that were tried are not noted one by one. */
const MOST_BITS = 1 << 25;

function placesAt(chars: Uint8Array, textStart: number, textEnd: number, at: number): number {
	const before = at > textStart ? chars[at - 1]! : -1;
	const after = at < textEnd ? chars[at]! : -1;
	const isBoundary = (before >= 0 && wordBytes[before] === 1) !== (after >= 0 && wordBytes[after] === 1);
	return (
		(before < 0 ? place.beginText : 0) |
		(before < 0 || before === 10 ? place.beginLine : 0) |
		(after < 0 ? place.endText : 0) |
		(after < 0 || after === 10 ? place.endLine : 0) |
		(isBoundary ? place.wordBoundary : place.noWordBoundary)
	);
}

/** Finds the groups of a match whose start and end are known. */
export class GroupFinder {
	readonly #program: Program;
	#tried = new Uint32Array(64);
	#stack = new Int32Array(256);
	#threads: Threads | undefined;

	constructor(program: Program) {
		this.#program = program;
	}

	/** Writes start and end of each group to `slots`, from slot 2 on; -1 for groups that took no part. */
	find(chars: Uint8Array, textStart: number, textEnd: number, start: number, end: number, slots: Int32Array): void {
		slots.fill(-1, 2);
		if (this.#program.size * (end - start + 1) <= MOST_BITS) this.#walk(chars, textStart, textEnd, start, end, slots);
		else {
			this.#threads ??= new Threads(this.#program);
			this.#threads.find(chars, textStart, textEnd, start, end, slots);
		}
	}

	/** Tries all ways in their order, each instruction only once at each place. */
	#walk(chars: Uint8Array, textStart: number, textEnd: number, start: number, end: number, slots: Int32Array): void {
		const { ops, low, high, out, other, size, start: first } = this.#program;
		const words = (size * (end - start + 1) + 31) >>> 5;
		if (this.#tried.length < words) this.#tried = new Uint32Array(words * 2);
		else this.#tried.fill(0, 0, words);
		const tried = this.#tried;
		let stack = this.#stack;
		// Pairs of an instruction and a place, or of a slot (negative) and the value that it had.
		let depth = 0;
		stack[depth++] = first;
		stack[depth++] = start;
		while (depth > 0) {
			let at = stack[--depth]!;
			let id = stack[--depth]!;
			if (id < 0) {
				slots[~id] = at;
				continue;
			}
			for (;;) {
				const bit = (at - start) * size + id;
				if (tried[bit >>> 5]! & (1 << (bit & 31))) break;
				tried[bit >>> 5]! |= 1 << (bit & 31);
				const kind = ops[id];
				if (kind === op.byte) {
					if (at === end || chars[at]! < low[id]! || chars[at]! > high[id]!) break;
					at++;
				} else if (kind === op.place) {
					if (!(placesAt(chars, textStart, textEnd, at) & low[id]!)) break;
				} else if (kind === op.match) {
					if (at === end) return;
					break;
				} else if (kind === op.fail) break;
				else {
					if (depth + 2 > stack.length) {
						const larger = new Int32Array(stack.length * 2);
						larger.set(stack);
						stack = larger;
						this.#stack = larger;
					}
					if (kind === op.either) {
						stack[depth++] = other[id]!;
						stack[depth++] = at;
					} else if (low[id]! < slots.length) {
						stack[depth++] = ~low[id]!;
						stack[depth++] = slots[low[id]!]!;
						slots[low[id]!] = at;
					}
				}
				id = out[id]!;
			}
		}
	}
}

/** Runs all ways at once, one byte after the other, each with its own groups; for long texts. */
class Threads {
	readonly #program: Program;
	readonly #marks: Uint32Array;
	#mark = 1;

	constructor(program: Program) {
		this.#program = program;
		this.#marks = new Uint32Array(program.size);
	}

	find(chars: Uint8Array, textStart: number, textEnd: number, start: number, end: number, slots: Int32Array): void {
		const { ops, low, high, out, start: first } = this.#program;
		let threads: { id: number; slots: Int32Array }[] = [];
		this.#mark++;
		this.#follow(threads, first, slots.slice(), start, placesAt(chars, textStart, textEnd, start));
		for (let at = start; at < end; at++) {
			const next: typeof threads = [];
			const places = placesAt(chars, textStart, textEnd, at + 1);
			this.#mark++;
			for (const { id, slots: own } of threads) {
				if (ops[id] === op.byte && chars[at]! >= low[id]! && chars[at]! <= high[id]!) this.#follow(next, out[id]!, own, at + 1, places);
			}
			threads = next;
		}
		const best = threads.find(({ id }) => ops[id] === op.match);
		if (best) slots.set(best.slots.subarray(2), 2);
	}

	#follow(threads: { id: number; slots: Int32Array }[], first: number, own: Int32Array, at: number, places: number): void {
		const { ops, low, out, other } = this.#program;
		const stack: { id: number; slots: Int32Array }[] = [{ id: first, slots: own }];
		for (let thread = stack.pop(); thread; thread = stack.pop()) {
			const { id, slots } = thread;
			if (this.#marks[id] === this.#mark) continue;
			this.#marks[id] = this.#mark;
			const next = out[id]!;
			switch (ops[id]) {
				case op.either:
					stack.push({ id: other[id]!, slots }, { id: next, slots });
					break;
				case op.place:
					if (places & low[id]!) stack.push({ id: next, slots });
					break;
				case op.save: {
					const slot = low[id]!;
					let changed = slots;
					if (slot < slots.length) {
						changed = slots.slice();
						changed[slot] = at;
					}
					stack.push({ id: next, slots: changed });
					break;
				}
				case op.byte:
				case op.match:
					threads.push(thread);
			}
		}
	}
}
