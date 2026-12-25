import { bytesToString, stringToBytes } from "../../common/bstr.ts";

/** Headers of messages: a line for the version, and one for each header. Names and values are byte strings. */

const [LF, CR, SPACE, COLON] = [10, 13, 32, 58];
const version = "NATS/1.0";

const isSpace = (byte: number): boolean => byte === SPACE || (byte >= 9 && byte <= 13);

/** The hash that the C client puts names in order with. */
function hashOf(name: string): number {
	const byte = (at: number): number => name.charCodeAt(at);
	const word = (at: number): number => byte(at) | (byte(at + 1) << 8) | (byte(at + 2) << 16) | (byte(at + 3) << 24);
	const { length } = name;
	const prime = 709607;
	let hash = 2166136261;
	let at = 0;
	for (; length - at >= 16; at += 16) {
		const [low, high] = [word(at), word(at + 4)];
		hash = Math.imul(hash ^ ((low << 5) | (low >>> 27) | (high << 5)) ^ high, prime);
	}
	const rest = length - at;
	if (rest & 8) {
		hash = Math.imul(hash ^ word(at), prime);
		at += 8;
	}
	if (rest & 4) {
		hash = Math.imul(hash ^ word(at), prime);
		at += 4;
	}
	if (rest & 1) hash = Math.imul(hash ^ ((byte(at) << 24) >> 24), prime);
	return (hash ^ (hash >>> 16)) >>> 0;
}

/** Puts names in the order in which the C client goes through them. Each name is there once. */
function inOrder(names: readonly string[]): string[] {
	type Entry = readonly [name: string, hash: number];
	let buckets: Entry[][] = Array.from({ length: 4 }, () => []);
	for (const [i, name] of names.entries()) {
		const hash = hashOf(name);
		buckets[hash & (buckets.length - 1)]!.unshift([name, hash]);
		if (i + 1 <= buckets.length) continue;
		const wider: Entry[][] = Array.from({ length: 2 * buckets.length }, () => []);
		for (const entry of buckets.flat()) wider[entry[1] & (wider.length - 1)]!.unshift(entry);
		buckets = wider;
	}
	return buckets.flat().map(([name]) => name);
}

/** What stands in the first line behind the version: a number and maybe a text. Only the server itself says something there. */
export function statusOf(headers: Uint8Array): { readonly code: number; readonly text: string } | undefined {
	const line = bytesToString(headers, version.length, headers.indexOf(CR)).trim();
	return line === "" ? undefined : { code: Number(line.slice(0, 3)), text: line.slice(3).trim() };
}

/**
 * The headers of a message, each name once with its first value. The C client takes no headers at all if one of them is wrong, such
 * as one that ends the headers and has no value.
 */
export function readHeaders(bytes: Uint8Array): readonly (readonly [name: string, value: string])[] {
	const { length } = bytes;
	const values = new Map<string, string[]>();
	let name: string | undefined;
	let at = bytes.indexOf(LF) + 1;
	if (at === 0 || at === length) return [];
	while (at < length) {
		if (bytes[at] === CR) {
			if (at + 1 === length || (bytes[at + 1] === LF && at + 2 === length)) break;
			return [];
		}
		// A line that starts with a space belongs to the one before.
		const goesOn = isSpace(bytes[at]!);
		if (!goesOn) {
			const colon = bytes.indexOf(COLON, at);
			if (colon < 0) return [];
			name = bytesToString(bytes, at, colon);
			at = colon + 1;
		} else if (name === undefined) return [];
		while (at < length && isSpace(bytes[at]!)) at++;
		if (at === length) return [];
		const next = bytes.indexOf(LF, at);
		if (next < 0) return [];
		let end = next - 1;
		if (bytes[end] === CR) end--;
		while (end !== at && isSpace(bytes[end]!)) end--;
		const value = bytesToString(bytes, at, end + 1);
		const known = values.get(name!);
		if (!known) values.set(name!, [value]);
		else if (goesOn) known.push(`${known.pop()} ${value}`);
		else known.push(value);
		at = next + 1;
	}
	return inOrder([...values.keys()]).map((key) => [key, values.get(key)![0]!]);
}

/** The bytes of headers. If a name comes twice, the last value counts. Nothing if there are none. */
export function writeHeaders(headers: Iterable<readonly [name: string, value: string]>): Uint8Array | undefined {
	const values = new Map<string, string>();
	for (const [name, value] of headers) values.set(name, value);
	if (values.size === 0) return undefined;
	const lines = inOrder([...values.keys()]).map((name) => `${name}: ${values.get(name)!.replace(/[\r\n]/g, " ")}\r\n`);
	return stringToBytes(`${version}\r\n${lines.join("")}\r\n`);
}
