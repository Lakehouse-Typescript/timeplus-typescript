/** Regular expressions as programs for a machine that reads bytes. */
import { LAST_CHARACTER, type Ranges } from "./ranges.ts";
import { type Node, place, RegexError, repeatNode } from "./syntax.ts";

/** What an instruction does. Those that go on have the next one in `out`. */
export const op = {
	/** Never goes on. */
	fail: 0,
	/** Reads a byte from `low` to `high`. */
	byte: 1,
	/** Goes on in two places; `out` is the better one, `other` the one to take after that. */
	either: 2,
	/** Goes on if the place between two bytes is as wanted; `low` has the bits of {@link place}. */
	place: 3,
	/** Notes the position in slot `low`. */
	save: 4,
	match: 5,
} as const;

export interface Program {
	readonly ops: Uint8Array;
	readonly low: Uint32Array;
	readonly high: Uint8Array;
	readonly out: Uint32Array;
	readonly other: Uint32Array;
	readonly size: number;
	/** Where a match at a fixed position begins. */
	readonly start: number;
	/** The same, but the match may be anywhere behind. */
	readonly searchStart: number;
	/** Bytes that no instruction tells apart have the same class. */
	readonly classes: Uint8Array;
	readonly classCount: number;
}

/** The size at which RE2 gives up too, with the 64 MB of memory that Proton gives it. */
const MOST_INSTRUCTIONS = 699_050;

type ByteRange = readonly [low: number, high: number];

const continuation: ByteRange = [0x80, 0xbf];
/** Everything from U+0080 on. Allows some sequences that are not proper UTF-8, as RE2 does. */
const allLong: readonly (readonly ByteRange[])[] = [
	[[0xc2, 0xdf], continuation],
	[[0xe0, 0xef], continuation, continuation],
	[[0xf0, 0xf4], continuation, continuation, continuation],
];

function bytesOf(code: number): number[] {
	if (code < 0x80) return [code];
	if (code < 0x800) return [0xc0 | (code >> 6), 0x80 | (code & 63)];
	if (code < 0x10000) return [0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)];
	return [0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)];
}

/** Sequences of byte ranges that together stand for a run of characters. */
function addSequences(from: number, to: number, result: (readonly ByteRange[])[]): void {
	if (from === 0x80 && to === LAST_CHARACTER) {
		result.push(...allLong);
		return;
	}
	for (const last of [0x7f, 0x7ff, 0xffff]) {
		if (from > last || to <= last) continue;
		addSequences(from, last, result);
		addSequences(last + 1, to, result);
		return;
	}
	if (to >= 0x80) {
		// Either the bytes in front are the same, or those behind can be any.
		for (let bits = 6; bits <= 18; bits += 6) {
			const mask = (1 << bits) - 1;
			if ((from & ~mask) === (to & ~mask)) continue;
			const split = (from & mask) !== 0 ? (from | mask) + 1 : (to & mask) !== mask ? to & ~mask : undefined;
			if (split === undefined) continue;
			addSequences(from, split - 1, result);
			addSequences(split, to, result);
			return;
		}
	}
	const low = bytesOf(from);
	const high = bytesOf(to);
	result.push(low.map((byte, i) => [byte, high[i]!]));
}

const sequences = new WeakMap<Ranges, readonly (readonly ByteRange[])[]>();

function sequencesOf(ranges: Ranges): readonly (readonly ByteRange[])[] {
	const known = sequences.get(ranges);
	if (known) return known;
	const result: (readonly ByteRange[])[] = [];
	for (let i = 0; i < ranges.length; i += 2) addSequences(ranges[i]!, ranges[i + 1]!, result);
	sequences.set(ranges, result);
	return result;
}

class Compiler {
	readonly #ops: number[] = [];
	readonly #low: number[] = [];
	readonly #high: number[] = [];
	readonly #out: number[] = [];
	readonly #other: number[] = [];
	readonly #backward: boolean;
	/** Instructions for classes of characters that can be used again. */
	readonly #shared = new Map<string, number>();
	readonly #nullable = new Map<Node, boolean>();

	constructor(backward: boolean) {
		this.#backward = backward;
	}

	compile(node: Node): Program {
		const fail = this.#add(op.fail, 0);
		const match = this.#add(op.match, fail);
		const start = this.#compile(node, match);
		const loop = this.#add(op.either, start);
		this.#other[loop] = this.#add(op.byte, loop, 0, 255);
		return {
			ops: Uint8Array.from(this.#ops),
			low: Uint32Array.from(this.#low),
			high: Uint8Array.from(this.#high),
			out: Uint32Array.from(this.#out),
			other: Uint32Array.from(this.#other),
			size: this.#ops.length,
			start,
			searchStart: loop,
			...this.#classes(),
		};
	}

	#add(kind: number, out: number, low = 0, high = 0): number {
		if (this.#ops.length >= MOST_INSTRUCTIONS && !this.#backward) throw new RegexError("pattern too large - compile failed");
		this.#low.push(low);
		this.#high.push(high);
		this.#out.push(out);
		this.#other.push(0);
		return this.#ops.push(kind) - 1;
	}

	#either(better: number, other: number): number {
		const id = this.#add(op.either, better);
		this.#other[id] = other;
		return id;
	}

	/** Adds instructions for a node that go on at `next`, and gives the first one. */
	#compile(node: Node, next: number): number {
		switch (node.kind) {
			case "empty":
				return next;
			case "class":
				return this.#compileClass(node.ranges, next);
			case "byte":
				return this.#add(op.byte, next, 0, 255);
			case "place":
				return this.#add(op.place, next, this.#backward ? turnedPlace(node.place) : node.place);
			case "group": {
				if (this.#backward) return this.#compile(node.node, next);
				const inside = this.#compile(node.node, this.#add(op.save, next, 2 * node.index + 1));
				return this.#add(op.save, inside, 2 * node.index);
			}
			case "concat": {
				let id = next;
				if (this.#backward) for (const child of node.nodes) id = this.#compile(child, id);
				else for (let i = node.nodes.length - 1; i >= 0; i--) id = this.#compile(node.nodes[i]!, id);
				return id;
			}
			case "either": {
				let id = this.#compile(node.nodes.at(-1)!, next);
				for (let i = node.nodes.length - 2; i >= 0; i--) id = this.#either(this.#compile(node.nodes[i]!, next), id);
				return id;
			}
			case "quest":
				return this.#choose(this.#compile(node.node, next), next, node.greedy);
			case "plus":
				return this.#compileLoop(node.node, next, node.greedy).body;
			case "star": {
				const { loop, body } = this.#compileLoop(node.node, next, node.greedy);
				// A body that can be empty has to run once before the loop can end, or its parts would be tried in the wrong order.
				return this.#isNullable(node.node) ? this.#choose(body, next, node.greedy) : loop;
			}
			case "repeat":
				return this.#compileRepeat(node, next);
		}
	}

	#choose(body: number, next: number, greedy: boolean): number {
		return greedy ? this.#either(body, next) : this.#either(next, body);
	}

	#compileLoop(node: Node, next: number, greedy: boolean): { loop: number; body: number } {
		const loop = this.#add(op.either, next);
		const body = this.#compile(node, loop);
		this.#out[loop] = greedy ? body : next;
		this.#other[loop] = greedy ? next : body;
		return { loop, body };
	}

	#compileRepeat({ node, greedy, min, max }: Node & { kind: "repeat" }, next: number): number {
		if (node.kind === "empty") return next;
		let id = next;
		let copies = min;
		if (max < 0) {
			id = this.#compile(repeatNode(min === 0 ? "star" : "plus", node, greedy), next);
			copies--;
		}
		for (let i = min; i < max; i++) id = this.#choose(this.#compile(node, id), next, greedy);
		for (let i = 0; i < copies; i++) id = this.#compile(node, id);
		return id;
	}

	#isNullable(node: Node): boolean {
		const known = this.#nullable.get(node);
		if (known !== undefined) return known;
		const result = this.#findNullable(node);
		this.#nullable.set(node, result);
		return result;
	}

	#findNullable(node: Node): boolean {
		switch (node.kind) {
			case "class":
			case "byte":
				return false;
			case "concat":
				return node.nodes.every((child) => this.#isNullable(child));
			case "either":
				return node.nodes.some((child) => this.#isNullable(child));
			case "plus":
			case "group":
				return this.#isNullable(node.node);
			case "repeat":
				return node.min === 0 || this.#isNullable(node.node);
			default:
				return true;
		}
	}

	/** Makes a tree of the sequences for a class, as RE2 does, so that programs have the same size. */
	#compileClass(ranges: Ranges, next: number): number {
		this.#shared.clear();
		let root = 0;
		for (const sequence of sequencesOf(ranges)) {
			const id = this.#addSequence(sequence, next);
			root = root === 0 ? id : this.#merge(root, id);
		}
		return root;
	}

	/** Instructions that are likely to be of use for other sequences too are shared. */
	#addSequence(sequence: readonly ByteRange[], next: number): number {
		const last = sequence.length - 1;
		let id = next;
		if (this.#backward) {
			for (const [i, [low, high]] of sequence.entries()) {
				id = i === 0 || (low === high && i < last) ? this.#shareByte(low, high, id) : this.#add(op.byte, id, low, high);
			}
			return id;
		}
		for (let i = last; i >= 0; i--) {
			const [low, high] = sequence[i]!;
			id = i === last || (low < high && i > 0) ? this.#shareByte(low, high, id) : this.#add(op.byte, id, low, high);
		}
		return id;
	}

	/** Adds the sequence that begins at `id` to the tree at `root`, and gives the new root. */
	#merge(root: number, id: number): number {
		const parent = this.#findByte(root, id);
		if (parent < 0) return this.#either(root, id);
		const isRoot = this.#ops[parent] === op.byte;
		const isOther = !isRoot && this.#isSameByte(this.#other[parent]!, id);
		let branch = isRoot ? parent : isOther ? this.#other[parent]! : this.#out[parent]!;
		let top = root;
		if (this.#isShared(branch)) {
			branch = this.#add(op.byte, this.#out[branch]!, this.#low[branch], this.#high[branch]);
			if (isRoot) top = branch;
			else if (isOther) this.#other[parent] = branch;
			else this.#out[parent] = branch;
		}
		const rest = this.#out[id]!;
		if (!this.#isShared(id) && id === this.#ops.length - 1) this.#removeLast();
		this.#out[branch] = this.#merge(this.#out[branch]!, rest);
		return top;
	}

	/** The instruction that reads the same bytes as `id`, if it is `root`, or the `either` in front of it, or -1. */
	#findByte(root: number, id: number): number {
		if (this.#ops[root] === op.byte) return this.#isSameByte(root, id) ? root : -1;
		let at = root;
		while (this.#ops[at] === op.either) {
			if (this.#isSameByte(this.#other[at]!, id)) return at;
			// The ranges come in order, so in front of the last one there is none like this.
			if (!this.#backward) return -1;
			const better = this.#out[at]!;
			if (this.#ops[better] !== op.either) return this.#isSameByte(better, id) ? at : -1;
			at = better;
		}
		return -1;
	}

	#isSameByte(a: number, b: number): boolean {
		return this.#ops[a] === op.byte && this.#low[a] === this.#low[b] && this.#high[a] === this.#high[b];
	}

	#shareByte(low: number, high: number, out: number): number {
		const key = `${low} ${high} ${out}`;
		let id = this.#shared.get(key);
		if (id === undefined) {
			id = this.#add(op.byte, out, low, high);
			this.#shared.set(key, id);
		}
		return id;
	}

	#isShared(id: number): boolean {
		return this.#shared.has(`${this.#low[id]} ${this.#high[id]} ${this.#out[id]}`);
	}

	#removeLast(): void {
		for (const list of [this.#ops, this.#low, this.#high, this.#out, this.#other]) list.pop();
	}

	#classes(): { classes: Uint8Array; classCount: number } {
		const starts = new Uint8Array(257);
		const addRange = (low: number, high: number) => {
			starts[low] = 1;
			starts[high + 1] = 1;
		};
		for (let id = 0; id < this.#ops.length; id++) {
			if (this.#ops[id] === op.byte) addRange(this.#low[id]!, this.#high[id]!);
			else if (this.#ops[id] === op.place) {
				addRange(10, 10);
				for (const [low, high] of wordRanges) addRange(low, high);
			}
		}
		const classes = new Uint8Array(256);
		let count = 0;
		for (let byte = 0; byte < 256; byte++) {
			if (byte > 0 && starts[byte]) count++;
			classes[byte] = count;
		}
		return { classes, classCount: count + 1 };
	}
}

const wordRanges: readonly ByteRange[] = [
	[48, 57],
	[65, 90],
	[95, 95],
	[97, 122],
];

/** 1 for letters, digits and the underscore. */
export const wordBytes = Uint8Array.from({ length: 256 }, (_, byte) =>
	wordRanges.some(([low, high]) => byte >= low && byte <= high) ? 1 : 0,
);

/** The same place for a program that reads backwards. */
function turnedPlace(bits: number): number {
	switch (bits) {
		case place.beginLine:
			return place.endLine;
		case place.endLine:
			return place.beginLine;
		case place.beginText:
			return place.endText;
		case place.endText:
			return place.beginText;
		default:
			return bits;
	}
}

/** Makes the program of a regular expression. One that reads backwards finds the start of a match from its end; it has no groups. */
export function compileProgram(node: Node, backward = false): Program {
	return new Compiler(backward).compile(node);
}

/** True if a match can only be at the start of the text. */
export function startsAtText(node: Node): boolean {
	switch (node.kind) {
		case "place":
			return node.place === place.beginText;
		case "group":
			return startsAtText(node.node);
		case "concat":
			return node.nodes.length > 0 && startsAtText(node.nodes[0]!);
		default:
			return false;
	}
}

/** The bytes that every match begins with, and whether the whole expression is nothing but these. */
export function literalPrefix(node: Node): { readonly bytes: number[]; readonly isAll: boolean } {
	switch (node.kind) {
		case "empty":
			return { bytes: [], isAll: true };
		case "class": {
			const isOne = node.ranges.length === 2 && node.ranges[0] === node.ranges[1];
			return { bytes: isOne ? bytesOf(node.ranges[0]!) : [], isAll: isOne };
		}
		case "group":
			return { bytes: literalPrefix(node.node).bytes, isAll: false };
		case "plus":
			return { bytes: literalPrefix(node.node).bytes, isAll: false };
		case "concat": {
			const bytes: number[] = [];
			for (const child of node.nodes) {
				const part = literalPrefix(child);
				bytes.push(...part.bytes);
				if (!part.isAll) return { bytes, isAll: false };
			}
			return { bytes, isAll: true };
		}
		default:
			return { bytes: [], isAll: false };
	}
}
