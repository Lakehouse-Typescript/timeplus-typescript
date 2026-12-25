import type { Header } from "../common/block.ts";
import { ByteReader } from "../common/bytes.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { type InputBlock, type InputFormat, isEndOfInput } from "./input-format.ts";
import { joinBytes } from "./read-blocks.ts";
import { createInput, type Format, findFormat } from "./registry.ts";

/** Reads just as many rows as are wanted from bytes that go on for ever, such as the output of a program that waits for the next query. */
export class RowStream {
	readonly #input: InputFormat;
	readonly #findRowsEnd: Format["findRowsEnd"];
	readonly #settings: FormatSettings;
	readonly #next: () => Promise<Uint8Array | undefined>;
	#bytes: Uint8Array;
	#isFirst = true;
	#hasEnded = false;

	/** `start` are bytes that came before those of `next`. */
	constructor(
		format: string,
		header: Header,
		settings: FormatSettings,
		next: () => Promise<Uint8Array | undefined>,
		start: Uint8Array = new Uint8Array(),
	) {
		this.#input = createInput(format, header, settings, {});
		this.#findRowsEnd = findFormat(format).findRowsEnd;
		this.#settings = settings;
		this.#next = next;
		this.#bytes = start;
	}

	/** Gives fewer rows only if there are no more. */
	async *take(rows: number): AsyncGenerator<InputBlock, void> {
		for (let missing = rows; missing > 0; ) {
			this.#input.maxRows = missing;
			const read = await this.#read();
			if (read && read.block.rows > 0) {
				yield read;
				missing -= read.block.rows;
			} else if (this.#hasEnded) return;
			else {
				const more = await this.#next();
				if (more) this.#bytes = joinBytes([this.#bytes, more]);
				else this.#hasEnded = true;
			}
		}
	}

	/** Reads a block, if there are enough bytes for it. */
	async #read(): Promise<InputBlock | undefined> {
		const bytes = this.#bytes;
		const isWhole = this.#hasEnded || !this.#findRowsEnd;
		const end = isWhole ? bytes.length : this.#findRowsEnd!(bytes, bytes.length, this.#settings, this.#isFirst, true);
		if (end === 0 && !this.#hasEnded) return undefined;
		const input = new ByteReader(bytes, 0, end);
		// These have to be read to know whether all of a block is there.
		const isTry = !this.#findRowsEnd && !this.#input.isPartial;
		this.#input.feed(input, isTry || this.#hasEnded);
		let read: InputBlock | undefined;
		try {
			read = await this.#input.read();
		} catch (error) {
			if (isTry && !this.#hasEnded && isEndOfInput(error)) return undefined;
			throw error;
		}
		this.#bytes = bytes.subarray(input.position);
		if (input.position > 0) this.#isFirst = false;
		return read;
	}
}
