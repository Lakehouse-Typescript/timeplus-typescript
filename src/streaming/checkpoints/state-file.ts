import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { BlockCompressor, BlockDecompressor, joinBytes, transformAll } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import { isTurnOver, nextTurn } from "../../processors/turns.ts";
import type { Files, OpenFile } from "../../storage/files.ts";

/**
 * The state of one operator: a byte with the format, the version of the operator, and pieces that can be read one after the other. Each
 * consists of frames: a word that is twice their size, plus one for the last of the piece, and compressed bytes. Format 1 had a single
 * piece without frames.
 */
const FORMAT = 2;
/** So many bytes are compressed without a break. */
const STEP = 1 << 20;

export class StateWriter {
	readonly #file: OpenFile;
	readonly #isAbandoned: () => boolean;

	constructor(files: Files, path: string, version: number, isAbandoned: () => boolean) {
		this.#file = files.open(path, "write");
		this.#isAbandoned = isAbandoned;
		this.#file.truncate(0);
		const head = new ByteWriter();
		head.u8(FORMAT);
		head.varUInt(version);
		this.#file.append(head.view());
	}

	async add(piece: Uint8Array): Promise<void> {
		const compressor = new BlockCompressor();
		for (let start = 0; start < piece.length; start += STEP) {
			this.#addFrame(compressor.push(piece.subarray(start, start + STEP)), false);
			if (isTurnOver()) await nextTurn();
			if (this.#isAbandoned()) return;
		}
		this.#addFrame(compressor.finish(), true);
	}

	#addFrame(bytes: Uint8Array, isLast: boolean): void {
		if (bytes.length === 0 && !isLast) return;
		const head = new ByteWriter();
		head.u32(2 * bytes.length + (isLast ? 1 : 0));
		this.#file.append(head.view());
		this.#file.append(bytes);
	}

	/** Waits until the disk has it. Returns the bytes of the file. */
	async finish(): Promise<number> {
		const file = this.#file;
		if (file.syncLater) await file.syncLater();
		else file.sync();
		return file.size();
	}

	close(): void {
		this.#file.close();
	}
}

/** Reads a state. Only one piece of it is in memory at a time. */
export function readState(files: Files, path: string, read: (input: ByteReader, version: number) => void): void {
	const file = files.open(path, "read");
	try {
		const head = new ByteReader(file.read(0, 16));
		const format = head.u8();
		if (format !== FORMAT && format !== 1) {
			throw new DbError("RECOVER_CHECKPOINT_FAILED", `Unknown format ${format} of the checkpoint file ${path}`);
		}
		const version = head.varUInt();
		let next = head.position;
		if (format === 1) {
			read(new ByteReader(transformAll(new BlockDecompressor(), file.read(next, file.size() - next))), version);
			return;
		}
		const more = (): Uint8Array => {
			const decompressor = new BlockDecompressor();
			const parts: Uint8Array[] = [];
			for (let isLast = next >= file.size(); !isLast; ) {
				const word = new ByteReader(file.read(next, 4)).u32();
				isLast = word % 2 === 1;
				parts.push(decompressor.push(file.read(next + 4, word >>> 1)));
				next += 4 + (word >>> 1);
			}
			decompressor.finish();
			return joinBytes(parts);
		};
		const input = new ByteReader(more());
		input.more = more;
		read(input, version);
	} finally {
		file.close();
	}
}
