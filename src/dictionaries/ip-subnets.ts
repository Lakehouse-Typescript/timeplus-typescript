import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { unstableSort } from "../processors/sort/unstable.ts";
import { readIpv6, writeIpv4Text, writeIpv6Text } from "../serialization/quoted.ts";

/** What an ipv4 address begins with when it is written as an ipv6 one. */
const MAPPED = 0xffff;

/** Bits of the four words of an address that belong to the network. */
const maskOf = (prefix: number, word: number): number => {
	const bits = prefix - 32 * word;
	return bits >= 32 ? 0xffffffff : bits <= 0 ? 0 : ~(0xffffffff >>> bits) >>> 0;
};

/** One of up to four numbers of an ipv4 address: decimal, octal after `0`, or hexadecimal after `0x`. */
function readPart(text: string): number {
	if (/^0x[\da-f]+$/i.test(text)) return Number.parseInt(text, 16);
	if (/^0[0-7]*$/.test(text)) return Number.parseInt(text, 8);
	return /^[1-9]\d*$/.test(text) ? Number(text) : Number.NaN;
}

/** Reads an ipv4 address like `inet_aton`, for which the last number stands for all bytes that are left. */
function readIpv4Loosely(text: string): number | undefined {
	const parts = text
		.replace(/[ \t\n\v\f\r].*$/s, "")
		.split(".")
		.map(readPart);
	const last = parts.pop()!;
	if (parts.length > 3 || !(last < 256 ** (4 - parts.length)) || !parts.every((part) => part < 256)) return undefined;
	return parts.reduce((sum, part, i) => sum + part * 256 ** (3 - i), last);
}

/** The four words of an address, and whether it is one of ipv4. Undefined if it is none, for which the zero address counts too. */
function readAddress(text: string): { words: number[]; isShort: boolean } | undefined {
	const trimmed = text.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, "");
	const short = text === "" || trimmed === "0.0.0.0" ? 0 : readIpv4Loosely(text) || undefined;
	if (short !== undefined) return { words: [0, 0, MAPPED, short], isShort: true };
	const bytes = new Uint8Array(16);
	if (trimmed !== "::") {
		const input = new ByteReader(stringToBytes(text));
		if (!readIpv6(input, bytes) || !input.atEnd || !bytes.some((byte) => byte !== 0)) return undefined;
	}
	const view = new DataView(bytes.buffer);
	return { words: [0, 4, 8, 12].map((offset) => view.getUint32(offset)), isShort: false };
}

/** An address with the number of its first bits that belong to the network. */
export interface Subnet {
	readonly words: readonly number[];
	/** For ipv4 the 96 bits in front of the address are among them. */
	readonly prefix: number;
	readonly isShort: boolean;
}

/** Reads `192.168.0.0/16`, or an address alone. Bits behind the prefix are cleared. */
export function readSubnet(text: string): Subnet {
	const fail = (reason: string): never => {
		throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Can't parse address "${text}": ${reason}`);
	};
	const slash = text.indexOf("/");
	const address = readAddress(slash < 0 ? text : text.slice(0, slash)) ?? fail("Invalid address");
	const { words, isShort } = address;
	if (slash < 0) return { words, prefix: 128, isShort };
	const digits = text.slice(slash + 1);
	if (!/^\d+$/.test(digits) || Number(digits) > 255) fail("DB::Exception");
	const length = Number(digits);
	if (length > (isShort ? 32 : 128)) fail("Invalid argument");
	const prefix = isShort ? length + 96 : length;
	return { words: words.map((word, i) => (word & maskOf(prefix, i)) >>> 0), prefix, isShort };
}

/** Finds the smallest of many subnets that an address is in. */
export class SubnetIndex {
	/** Four words for each address, in order. */
	readonly #words: Uint32Array;
	readonly #prefixes: Uint8Array;
	/** The next greater subnet that one is in, or itself. */
	readonly #parents: Uint32Array;
	/** For each subnet a row that has it. */
	readonly rows: Uint32Array;
	/** All addresses are those of ipv4. */
	readonly isShort: boolean;

	constructor(subnets: readonly Subnet[]) {
		this.isShort = subnets.every(({ isShort }) => isShort);
		const compare = (a: Subnet, b: Subnet): number => {
			for (let i = 0; i < 4; i++) if (a.words[i] !== b.words[i]) return a.words[i]! - b.words[i]!;
			return a.prefix - b.prefix;
		};
		const order = Uint32Array.from(subnets.keys());
		// Which of the rows with the same subnet wins depends on the way of sorting.
		unstableSort(order, 0, order.length, (a, b) => compare(subnets[a]!, subnets[b]!) < 0);
		this.rows = order.filter((row, i) => i === 0 || compare(subnets[row]!, subnets[order[i - 1]!]!) !== 0);
		this.#words = new Uint32Array(4 * this.size);
		this.#prefixes = new Uint8Array(this.size);
		this.#parents = new Uint32Array(this.size);
		const open: number[] = [];
		for (const [i, row] of this.rows.entries()) {
			const { words, prefix } = subnets[row]!;
			this.#words.set(words, 4 * i);
			this.#prefixes[i] = prefix;
			while (open.length > 0 && !(this.#prefixes[open.at(-1)!]! < prefix && this.#holds(open.at(-1)!, words, 0))) open.pop();
			this.#parents[i] = open.at(-1) ?? i;
			open.push(i);
		}
	}

	get size(): number {
		return this.rows.length;
	}

	#holds(subnet: number, words: ArrayLike<number>, start: number): boolean {
		const prefix = this.#prefixes[subnet]!;
		for (let i = 0; i < 4 && 32 * i < prefix; i++) {
			if (((words[start + i]! ^ this.#words[4 * subnet + i]!) & maskOf(prefix, i)) !== 0) return false;
		}
		return true;
	}

	#compare(subnet: number, words: ArrayLike<number>, start: number): number {
		for (let i = 0; i < 4; i++) {
			const difference = this.#words[4 * subnet + i]! - words[start + i]!;
			if (difference !== 0) return difference;
		}
		return 0;
	}

	/** Number of subnets whose address is less than another one, or the same and `prefix` is greater than theirs. */
	#countBefore(words: ArrayLike<number>, start: number, prefix: number): number {
		let low = 0;
		let high = this.size;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if ((this.#compare(middle, words, start) || this.#prefixes[middle]! - prefix) < 0) low = middle + 1;
			else high = middle;
		}
		return low;
	}

	/** Number of the subnet for the address at some place in an array, or -1. */
	find(words: Uint32Array, start: number): number {
		let subnet = this.#countBefore(words, start, 256) - 1;
		while (subnet >= 0 && !this.#holds(subnet, words, start)) subnet = this.#parents[subnet] === subnet ? -1 : this.#parents[subnet]!;
		return subnet;
	}

	/** Number of just this subnet, or -1. */
	findSame(words: Uint32Array, start: number, prefix: number): number {
		const subnet = this.#countBefore(words, start, prefix);
		return subnet < this.size && this.#prefixes[subnet] === prefix && this.#compare(subnet, words, start) === 0 ? subnet : -1;
	}

	/** Text of a subnet. If there is any address of ipv6, all are written in this way. */
	textOf(subnet: number): string {
		return subnetText(this.#words, 4 * subnet, this.#prefixes[subnet]!, this.isShort);
	}
}

export function subnetText(words: ArrayLike<number>, start: number, prefix: number, isShort: boolean): string {
	const output = new ByteWriter();
	if (isShort) writeIpv4Text(output, words[start + 3]!);
	else {
		const bytes = new DataView(new ArrayBuffer(16));
		for (let i = 0; i < 4; i++) bytes.setUint32(4 * i, words[start + i]!);
		writeIpv6Text(output, new Uint8Array(bytes.buffer), 0);
	}
	return `${bytesToString(output.view())}/${isShort ? prefix - 96 : prefix}`;
}
