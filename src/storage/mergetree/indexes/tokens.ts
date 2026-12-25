import { stringToBytes } from "../../../common/bstr.ts";

type VisitToken = (bytes: Uint8Array, start: number, end: number) => void;

/** How texts are cut into the pieces that an index remembers. */
export interface Tokenizer {
	/** Pieces of a text. */
	split(bytes: Uint8Array, start: number, end: number, visit: VisitToken): void;
	/** Pieces that each text must have which matches a pattern of `LIKE`. */
	splitPattern(pattern: string, visit: VisitToken): void;
}

/** Bytes of the UTF-8 character that starts with `byte`. */
export const characterLength = (byte: number): number =>
	byte < 0x80 || byte >= 0xf8 ? 1 : byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;

/** All runs of `n` characters. */
export class Ngrams implements Tokenizer {
	readonly #n: number;

	constructor(n: number) {
		this.#n = n;
	}

	split(bytes: Uint8Array, start: number, end: number, visit: VisitToken): void {
		for (let first = start; first < end; first += characterLength(bytes[first]!)) {
			let last = first;
			let characters = 0;
			while (characters < this.#n && last < end) {
				last += characterLength(bytes[last]!);
				characters++;
			}
			if (characters < this.#n) return;
			visit(bytes, first, last);
		}
	}

	splitPattern(pattern: string, visit: VisitToken): void {
		for (let first = 0; first < pattern.length; ) {
			let token = "";
			let characters = 0;
			let escaped = false;
			for (let i = first; characters < this.#n; ) {
				if (i >= pattern.length) return;
				const character = pattern[i]!;
				const isSpecial = character === "%" || character === "_";
				if (escaped && (isSpecial || character === "\\")) {
					token += character;
					characters++;
					escaped = false;
					i++;
				} else if (isSpecial) {
					token = "";
					characters = 0;
					first = ++i;
				} else if (!escaped && character === "\\") {
					escaped = true;
					i++;
				} else {
					const length = characterLength(character.charCodeAt(0));
					token += pattern.slice(i, i + length);
					i += length;
					characters++;
					escaped = false;
				}
			}
			visit(stringToBytes(token), 0, token.length);
			first += characterLength(pattern.charCodeAt(first));
		}
	}
}

/** True for digits, letters and all that is not ASCII. */
const isWordByte = (byte: number): boolean =>
	byte >= 0x80 || (byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122);

/** Words: runs of letters and digits. */
export class Words implements Tokenizer {
	split(bytes: Uint8Array, start: number, end: number, visit: VisitToken): void {
		for (let i = start; i < end; ) {
			while (i < end && !isWordByte(bytes[i]!)) i++;
			const first = i;
			while (i < end && isWordByte(bytes[i]!)) i++;
			if (i > first) visit(bytes, first, i);
		}
	}

	splitPattern(pattern: string, visit: VisitToken): void {
		let token = "";
		// Something unknown comes before the word.
		let open = false;
		let escaped = false;
		for (let i = 0; i < pattern.length; ) {
			const character = pattern[i]!;
			if (!escaped && (character === "%" || character === "_")) {
				token = "";
				open = true;
				i++;
			} else if (!escaped && character === "\\") {
				escaped = true;
				i++;
			} else if (!isWordByte(character.charCodeAt(0))) {
				// The character behind a word is looked at again as if nothing had come before it.
				if (!open && token !== "") visit(stringToBytes(token), 0, token.length);
				else i++;
				token = "";
				open = false;
				escaped = false;
			} else {
				const length = characterLength(character.charCodeAt(0));
				token += pattern.slice(i, i + length);
				i += length;
				escaped = false;
			}
		}
		if (!open && token !== "") visit(stringToBytes(token), 0, token.length);
	}
}
