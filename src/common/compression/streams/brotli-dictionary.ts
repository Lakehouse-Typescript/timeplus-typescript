/** The words that brotli can point at, and the ways in which it changes them. */
import { transformAll } from "../transform.ts";
import { brotliWords } from "./brotli-words.ts";
import { Inflater } from "./inflate.ts";

/** There are `2 ** wordBits[length]` words of each length. */
const wordBits = [0, 0, 0, 0, 10, 10, 11, 11, 10, 10, 10, 10, 10, 9, 9, 8, 7, 7, 8, 7, 7, 6, 6, 5, 5];

/** Where the words of each length begin. */
const wordStarts: number[] = [];
let start = 0;
for (const [length, bits] of wordBits.entries()) {
	wordStarts.push(start);
	if (bits > 0) start += length << bits;
}

/** What may stand before or behind a word. */
// biome-ignore format: a list of short texts
const affixes = [
	" ", ", ", " of the ", " of ", "s ", ".", " and ", " in ", '"', " to ", '">', "\n", ". ", "]", " for ", " a ", " that ", "'", " with ", " from ",
	" by ", "(", ". The ", " on ", " as ", " is ", "ing ", "\n\t", ":", "ed ", '="', " at ", "ly ", ",", "='", ".com/", ". This ", " not ", "er ",
	"al ", "ful ", "ive ", "less ", "est ", "ize ", "\xc2\xa0", "ous ", " the ", "e ", "",
];
const NO_AFFIX = affixes.length - 1;

/**
 * The changes: the number of the text before the word, what happens to the word, and the number of the text behind it. `=` leaves the word as it
 * is, `u` makes its first letter a capital, `U` all of them, `-n` drops the last letters and `+n` the first ones.
 */
const changes =
	`= =0 0=0 +1 u0 =47 0= 4=0 =3 u =6 +2 -1 1=0 =1 0u0 =7 =9 48=0 =8 =5 =10 =11 -3 =13 =14 +3 -2 =15 =16 0u =12 5= 0=1 +4 =18 =17 =19 =20
+5 +6 47= -4 =22 U =23 =24 =25 -7 -126 =27 =28 0=12 =29 +9 +7 -6 =21 u1 -8 =31 =32 47=3 -5 -9 0u1 u8 5=21 U0 u10 =30 0=5 35= 47=2 u17 =36 =33 5=0
u21 u5 =37 0=30 =38 0U0 =39 0U =34 U8 u12 0=21 =40 0u12 =41 =42 U17 =43 0u5 U10 0=34 u33 =44 U5 45= 0=33 u30 U30 =46 U1 u34 0u33 0U30 0U1 U33 U21
U12 0U5 U34 0U12 0u30 0U34 0u34`
		.split(/\s/)
		.map((text) => {
			const [, before, change, behind] = /^(\d*)([=uU]|[-+]\d)(\d*)$/.exec(text)!;
			const kind = change![0]!;
			return {
				before: affixes[before ? Number(before) : NO_AFFIX]!,
				behind: affixes[behind ? Number(behind) : NO_AFFIX]!,
				dropFirst: kind === "+" ? Number(change![1]) : 0,
				dropLast: kind === "-" ? Number(change![1]) : 0,
				capitals: kind === "u" ? 1 : kind === "U" ? 24 : 0,
			};
		});

/** A changed word has at most this many bytes. */
export const MAX_WORD = 24 + 2 * 8;

let words: Uint8Array | undefined;

/** Makes a letter a capital as brotli does it, which is right for ASCII and for some of the other letters. Gives its size. */
function capitalize(bytes: Uint8Array, at: number): number {
	const byte = bytes[at]!;
	if (byte < 0xc0) {
		if (byte >= 0x61 && byte <= 0x7a) bytes[at] = byte ^ 32;
		return 1;
	}
	if (byte < 0xe0) {
		bytes[at + 1]! ^= 32;
		return 2;
	}
	bytes[at + 2]! ^= 5;
	return 3;
}

function writeAscii(text: string, out: Uint8Array, at: number): number {
	for (let i = 0; i < text.length; i++) out[at++] = text.charCodeAt(i);
	return at;
}

/** Writes the word with a number, which also says how it is changed. Gives the end of it, or -1 if there is no such word. */
export function writeWord(length: number, number: number, out: Uint8Array, at: number): number {
	const bits = wordBits[length];
	const change = bits ? changes[number >>> bits] : undefined;
	if (!bits || !change) return -1;
	words ??= transformAll(
		new Inflater("raw"),
		Uint8Array.from(atob(brotliWords), (char) => char.charCodeAt(0)),
	);
	const from = wordStarts[length]! + (number & ((1 << bits) - 1)) * length;
	const begin = writeAscii(change.before, out, at);
	let end = begin;
	for (let i = from + change.dropFirst; i < from + length - change.dropLast; i++) out[end++] = words[i]!;
	// A letter of several bytes may reach past the word; what it changes there is written again below.
	for (let i = begin, left = change.capitals; i < end && left > 0; left--) i += capitalize(out, i);
	return writeAscii(change.behind, out, end);
}
