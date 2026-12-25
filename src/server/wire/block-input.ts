import type { Block } from "../../common/block.ts";
import { ByteReader } from "../../common/bytes.ts";
import { blockSize, CHECKSUM_SIZE, checkedContentSize, DEFAULT_BLOCK_SIZE, decompressBlockInto } from "../../common/compression/index.ts";
import { NativeReader, type NativeReaderOptions } from "../../formats/index.ts";
import { type ByteInput, isShortInput } from "./byte-input.ts";

/** Size of the header of a compressed piece with its checksum. */
const PIECE_HEADER = CHECKSUM_SIZE + 9;
/** Milliseconds without a new byte after which a block may be complete. */
const IDLE = 1;

/** Reads the blocks of a connection. They do not say how long they are, so they are read as far as they are here. */
export class BlockInput {
	readonly #input: ByteInput;
	readonly #reader: NativeReader;
	readonly #isCompressed: boolean;
	/** What the compressed pieces held that is not read yet. */
	#content = new Uint8Array(0);
	#start = 0;
	#end = 0;

	constructor(input: ByteInput, isCompressed: boolean, options: NativeReaderOptions) {
		this.#input = input;
		this.#isCompressed = isCompressed;
		this.#reader = new NativeReader(options);
	}

	get info(): NativeReader["info"] {
		return this.#reader.info;
	}

	/** The next block. */
	read(): Promise<Block> {
		return this.#isCompressed ? this.#readCompressed() : this.#readPlain();
	}

	async #readPlain(): Promise<Block> {
		const input = this.#input;
		await input.need(1);
		for (;;) {
			const started = performance.now();
			const reader = input.reader();
			const from = reader.position;
			try {
				const block = this.#reader.readOn(reader);
				input.skip(reader.position - from);
				return block;
			} catch (error) {
				if (!isShortInput(error)) throw error;
				input.skip(reader.position - from);
			}
			// What is not finished is read again, so there should be a good deal more of it then.
			const had = input.available;
			await input.wait(2 * had, IDLE + 2 * Math.ceil(performance.now() - started));
			if (input.available === had) await input.need(had + 1);
		}
	}

	async #readCompressed(): Promise<Block> {
		for (;;) {
			if (this.#start < this.#end) {
				const reader = new ByteReader(this.#content, this.#start, this.#end);
				try {
					const block = this.#reader.readOn(reader);
					this.#start = reader.position;
					return block;
				} catch (error) {
					if (!isShortInput(error)) throw error;
					this.#start = reader.position;
				}
			}
			// A piece that is not full is the last one of its block.
			const wanted = 2 * (this.#end - this.#start);
			let size = await this.#readPiece();
			while (size >= DEFAULT_BLOCK_SIZE && this.#end - this.#start < wanted && (await this.#input.wait(PIECE_HEADER, IDLE))) {
				size = await this.#readPiece();
			}
		}
	}

	/** Reads one compressed piece and gives the size of what was in it. */
	async #readPiece(): Promise<number> {
		const input = this.#input;
		await input.need(PIECE_HEADER);
		const header = input.reader();
		const packed = blockSize(header.bytes, header.position, header.end)!;
		await input.need(packed);
		const piece = await input.take(packed);
		const size = checkedContentSize(piece, 0);
		if (this.#end + size > this.#content.length) {
			const rest = this.#end - this.#start;
			const grown = new Uint8Array(rest === 0 ? size : 2 * (rest + size));
			grown.set(this.#content.subarray(this.#start, this.#end));
			this.#content = grown;
			this.#start = 0;
			this.#end = rest;
		}
		this.#end = decompressBlockInto(piece, 0, this.#content, this.#end);
		return size;
	}
}
