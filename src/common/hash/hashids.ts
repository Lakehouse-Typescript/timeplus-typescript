/** Short texts for numbers, as made by the library Hashids. All texts are byte strings. */

export const HASHIDS_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
const SEPARATORS = "cfhistuCFHISTU";
const LETTERS_FOR_SEPARATOR = 3.5;
const LETTERS_FOR_GUARD = 12;
const MIN_ALPHABET = 16;

function signedByte(text: string, at: number): number {
	return (text.charCodeAt(at) << 24) >> 24;
}

/** Changes the order of letters in a way that depends on the salt. */
function reorder(letters: string, salt: string): string {
	if (salt === "") return letters;
	const list = [...letters];
	let sum = 0;
	for (let i = list.length - 1, index = 0; i > 0; i--, index++) {
		index %= salt.length;
		const code = signedByte(salt, index);
		sum += code;
		// For bytes over 127 this can be negative, where Proton reads outside of the text and dies. Here it stays inside.
		const other = Math.abs((code + index + sum) % i);
		[list[i], list[other]] = [list[other]!, list[i]!];
	}
	return list.join("");
}

export class Hashids {
	readonly #salt: string;
	readonly #alphabet: string;
	readonly #guards: string;
	readonly #minLength: number;

	constructor(salt = "", minLength = 0, alphabet: string = HASHIDS_ALPHABET) {
		let separators = [...SEPARATORS].filter((letter) => alphabet.includes(letter)).join("");
		alphabet = [...alphabet].filter((letter) => !separators.includes(letter)).join("");
		if (alphabet.length + separators.length < MIN_ALPHABET) throw new RangeError("Alphabet must contain at least 16 unique characters");
		separators = reorder(separators, salt);
		let needed = Math.ceil(alphabet.length / LETTERS_FOR_SEPARATOR);
		// The separators would stand between several numbers. Here they only matter for what is left of the alphabet.
		if (separators.length < needed) {
			if (needed === 1) needed = 2;
			const more = needed - separators.length;
			if (more > 0) {
				separators += alphabet.slice(0, more);
				alphabet = alphabet.slice(more);
			}
		}
		alphabet = reorder(alphabet, salt);
		const guards = Math.ceil(alphabet.length / LETTERS_FOR_GUARD);
		if (alphabet.length < 3) {
			this.#guards = separators.slice(0, guards);
			this.#alphabet = alphabet;
		} else {
			this.#guards = alphabet.slice(0, guards);
			this.#alphabet = alphabet.slice(guards);
		}
		this.#salt = salt;
		this.#minLength = minLength;
	}

	encode(number: bigint): string {
		const sum = Number(number % 100n);
		const lottery = this.#alphabet[sum % this.#alphabet.length]!;
		const alphabet = reorder(this.#alphabet, lottery + this.#salt + this.#alphabet);
		const base = BigInt(alphabet.length);
		let text = "";
		do {
			text = alphabet[Number(number % base)]! + text;
			number /= base;
		} while (number !== 0n);
		text = lottery + text;
		return text.length < this.#minLength ? this.#lengthen(text, alphabet, sum) : text;
	}

	#lengthen(text: string, alphabet: string, sum: number): string {
		const guards = this.#guards;
		// The sum becomes an unsigned number of 64 bits.
		const guard = (at: number): string => guards[Number(BigInt.asUintN(64, BigInt(sum + signedByte(text, at))) % BigInt(guards.length))]!;
		text = guard(0) + text;
		if (text.length < this.#minLength) text += guard(2);
		const half = alphabet.length >> 1;
		while (text.length < this.#minLength) {
			alphabet = reorder(alphabet, alphabet);
			text = alphabet.slice(half) + text + alphabet.slice(0, half);
			const excess = text.length - this.#minLength;
			if (excess > 0) text = text.slice(excess >> 1, (excess >> 1) + this.#minLength);
		}
		return text;
	}
}
