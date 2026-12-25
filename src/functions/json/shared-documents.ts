import { JsonDocument } from "../../serialization/json-document.ts";
import type { Texts } from "../text/texts.ts";

/** The most values that are kept, which take 17 bytes each. */
const MOST = 1 << 20;
const nothing = new Uint8Array(0);

/** The same arrays with the same parser give the same values. */
interface Source {
	readonly chars: WeakRef<Uint8Array>;
	readonly offsets: WeakRef<Uint32Array>;
	readonly tolerant: boolean;
}

/**
 * Queries often take several values out of the same texts, with a function for each. Then the texts are parsed once for all of them. Few values
 * cost less without this, so it is only done if these texts or those before were wanted often enough.
 */
class SharedDocuments {
	readonly #document = new JsonDocument();
	/** The number of the value of each row; -1 if its text is not valid. */
	#roots = new Int32Array(0);
	/** For how many rows this is known. */
	#rows = 0;
	#source: Source | undefined;
	#uses = 0;
	/** How often the texts before were wanted. */
	#usesBefore = 0;

	/**
	 * Gives the values of the first rows of a column, as many as fit, or nothing if they are not shared. {@link close} has to follow. `least` is
	 * the number of functions from which on this is worth it.
	 */
	open(
		{ chars, offsets }: Texts,
		rows: number,
		tolerant: boolean,
		least: number,
	): { document: JsonDocument; roots: Int32Array } | undefined {
		const source = this.#source;
		if (source && source.offsets.deref() === offsets && source.chars.deref() === chars && source.tolerant === tolerant) {
			this.#uses++;
		} else {
			this.#source = { chars: new WeakRef(chars), offsets: new WeakRef(offsets), tolerant };
			this.#usesBefore = this.#uses;
			this.#uses = 1;
			this.#rows = 0;
		}
		if (this.#rows === 0 && this.#uses < least && this.#usesBefore < least) return undefined;
		if (this.#rows === 0) this.#parse(chars, offsets, rows, tolerant);
		else this.#document.bytesOfTexts = chars;
		return { document: this.#document, roots: this.#roots.subarray(0, this.#rows) };
	}

	/** Lets go of the texts. */
	close(): void {
		this.#document.bytesOfTexts = nothing;
	}

	#parse(chars: Uint8Array, offsets: Uint32Array, rows: number, tolerant: boolean): void {
		const document = this.#document;
		if (this.#roots.length < rows) this.#roots = new Int32Array(rows);
		document.clear(chars, tolerant);
		let row = 0;
		for (; row < rows && document.count < MOST; row++) this.#roots[row] = document.add(offsets[row]!, offsets[row + 1]!);
		this.#rows = row;
	}
}

export const sharedDocuments = new SharedDocuments();
