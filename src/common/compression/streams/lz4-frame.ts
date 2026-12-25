/** Frames of LZ4 blocks. */
import { DbError } from "../../errors.ts";
import { XxHash32, xxHash32 } from "../../hash/xx.ts";
import { lz4Bound, lz4CompressHighInto, lz4CompressInto, lz4Decode } from "../lz4.ts";
import { type ByteTransform, NO_BYTES, OutputWindow, PendingInput } from "../transform.ts";

const MAGIC = 0x184d2204;
/** Sixteen magic numbers for frames that are to be skipped. */
const SKIPPED_MAGIC = 0x184d2a50;
/** Blocks may point back that far. */
const WINDOW = 1 << 16;
/** The size of a block that is not compressed has this bit. */
const STORED = 2 ** 31;

const VERSION = 1 << 6;
const HAS_INDEPENDENT_BLOCKS = 1 << 5;
const HAS_BLOCK_CHECKSUM = 1 << 4;
const HAS_CONTENT_SIZE = 1 << 3;
const HAS_CONTENT_CHECKSUM = 1 << 2;
const HAS_DICTIONARY = 1;

/** The names of the C library. */
type Failure =
	| "frameType_unknown"
	| "headerVersion_wrong"
	| "reservedFlag_set"
	| "maxBlockSize_invalid"
	| "headerChecksum_invalid"
	| "blockChecksum_invalid"
	| "contentChecksum_invalid"
	| "decompressionFailed"
	| "frameSize_wrong";

function failed(reason: Failure): never {
	throw new DbError("LZ4_DECODER_FAILED", `LZ4 decompression failed. LZ4F version: 100. Error: ERROR_${reason}`);
}

interface Frame {
	readonly blockSize: number;
	readonly hasLinkedBlocks: boolean;
	readonly hasBlockChecksum: boolean;
	readonly checksum: XxHash32 | undefined;
	/** How much is missing of the size that the header says. */
	left: number | undefined;
	/** Only the checksum is missing. */
	isOver: boolean;
}

export class Lz4FrameDecompressor implements ByteTransform {
	readonly #input = new PendingInput();
	readonly #window = new OutputWindow();
	#frame: Frame | undefined;
	#toSkip = 0;

	push(chunk: Uint8Array): Uint8Array {
		this.#input.append(chunk);
		while (this.#step()) {}
		return this.#window.take();
	}

	/** A frame without an end is no error. */
	finish(): Uint8Array {
		return NO_BYTES;
	}

	/** Does the next part, or gives false if it is not there yet. */
	#step(): boolean {
		const input = this.#input;
		if (this.#toSkip > 0) {
			const skipped = Math.min(this.#toSkip, input.size);
			input.start += skipped;
			this.#toSkip -= skipped;
			return skipped > 0;
		}
		if (input.size < 4) return false;
		const view = new DataView(input.bytes.buffer, input.bytes.byteOffset + input.start, input.size);
		const frame = this.#frame;
		const used = !frame ? this.#readHeader(view) : frame.isOver ? this.#readChecksum(view, frame) : this.#readBlock(view, frame);
		input.start += used;
		return used > 0;
	}

	/** Gives the size of the header, or 0 if it is not there completely. */
	#readHeader(view: DataView): number {
		if (view.byteLength < 7) return 0;
		const magic = view.getUint32(0, true);
		if ((magic & ~15) === SKIPPED_MAGIC) {
			if (view.byteLength < 8) return 0;
			this.#toSkip = view.getUint32(4, true);
			return 8;
		}
		if (magic !== MAGIC) failed("frameType_unknown");
		const flags = view.getUint8(4);
		if (flags & 2) failed("reservedFlag_set");
		if (flags >> 6 !== 1) failed("headerVersion_wrong");
		const hasSize = (flags & HAS_CONTENT_SIZE) !== 0;
		const size = 7 + (hasSize ? 8 : 0) + (flags & HAS_DICTIONARY ? 4 : 0);
		if (view.byteLength < size) return 0;
		const block = view.getUint8(5);
		if (block & 0x80) failed("reservedFlag_set");
		if (block >> 4 < 4) failed("maxBlockSize_invalid");
		if (block & 15) failed("reservedFlag_set");
		const header = new Uint8Array(view.buffer, view.byteOffset + 4, size - 5);
		if (((xxHash32(header) >>> 8) & 255) !== view.getUint8(size - 1)) failed("headerChecksum_invalid");
		this.#frame = {
			blockSize: 1 << (2 * (block >> 4) + 8),
			hasLinkedBlocks: (flags & HAS_INDEPENDENT_BLOCKS) === 0,
			hasBlockChecksum: (flags & HAS_BLOCK_CHECKSUM) !== 0,
			checksum: flags & HAS_CONTENT_CHECKSUM ? new XxHash32() : undefined,
			left: hasSize ? view.getUint32(6, true) + view.getUint32(10, true) * 2 ** 32 : undefined,
			isOver: false,
		};
		this.#window.floor = this.#window.end;
		return size;
	}

	#readBlock(view: DataView, frame: Frame): number {
		const word = view.getUint32(0, true);
		if (word === 0) {
			if (frame.left) failed("frameSize_wrong");
			if (frame.checksum) frame.isOver = true;
			else this.#frame = undefined;
			return 4;
		}
		const size = word % STORED;
		if (size > frame.blockSize) failed("maxBlockSize_invalid");
		const used = 4 + size + (frame.hasBlockChecksum ? 4 : 0);
		if (view.byteLength < used) return 0;
		const bytes = new Uint8Array(view.buffer, view.byteOffset + 4, size);
		if (frame.hasBlockChecksum && xxHash32(bytes) !== view.getUint32(4 + size, true)) failed("blockChecksum_invalid");
		const window = this.#window;
		window.reserve(frame.blockSize, WINDOW);
		const start = window.end;
		if (word >= STORED) {
			window.bytes.set(bytes, start);
			window.end += size;
		} else {
			const floor = frame.hasLinkedBlocks ? Math.max(window.floor, start - WINDOW) : start;
			const end = lz4Decode(bytes, 0, size, window.bytes, start, start + frame.blockSize, floor);
			if (end < 0) failed("decompressionFailed");
			window.end = end;
		}
		if (frame.left !== undefined) frame.left -= window.end - start;
		frame.checksum?.update(window.bytes, start, window.end);
		return used;
	}

	/** The checksum of the whole text. */
	#readChecksum(view: DataView, frame: Frame): number {
		if (frame.checksum!.get() !== view.getUint32(0, true)) failed("contentChecksum_invalid");
		this.#frame = undefined;
		return 4;
	}
}

/** Blocks have 256 KB, as in Proton. */
const BLOCK = 1 << 18;
const BLOCK_CODE = 5 << 4;
/** From this level on the compressor takes its time. */
const FIRST_HIGH_LEVEL = 3;

export class Lz4FrameCompressor implements ByteTransform {
	readonly #level: number;
	readonly #block = new Uint8Array(BLOCK);
	#size = 0;
	#hasStarted = false;

	constructor(level = 1) {
		this.#level = level;
	}

	push(chunk: Uint8Array): Uint8Array {
		return this.#write(chunk);
	}

	/** Gives all that was put in, so that nobody has to wait until a block is full. */
	flush(): Uint8Array {
		return this.#write(NO_BYTES, true);
	}

	finish(): Uint8Array {
		return this.#write(NO_BYTES, true, true);
	}

	#write(chunk: Uint8Array, endsBlock = false, isLast = false): Uint8Array {
		const blocks = Math.floor((this.#size + chunk.length) / BLOCK) + 1;
		const out = new Uint8Array(7 + blocks * (4 + BLOCK) + lz4Bound(BLOCK));
		const view = new DataView(out.buffer);
		let at = 0;
		if (!this.#hasStarted) {
			this.#hasStarted = true;
			view.setUint32(0, MAGIC, true);
			out[4] = VERSION | HAS_INDEPENDENT_BLOCKS;
			out[5] = BLOCK_CODE;
			out[6] = xxHash32(out, 4, 6) >>> 8;
			at = 7;
		}
		for (let taken = 0; taken < chunk.length; ) {
			const size = Math.min(BLOCK - this.#size, chunk.length - taken);
			this.#block.set(chunk.subarray(taken, taken + size), this.#size);
			this.#size += size;
			taken += size;
			if (this.#size === BLOCK) at = this.#writeBlock(out, view, at);
		}
		if (endsBlock && this.#size > 0) at = this.#writeBlock(out, view, at);
		if (isLast) {
			view.setUint32(at, 0, true);
			at += 4;
		}
		return out.slice(0, at);
	}

	#writeBlock(out: Uint8Array, view: DataView, at: number): number {
		const size = this.#size;
		this.#size = 0;
		const start = at + 4;
		const end =
			this.#level < FIRST_HIGH_LEVEL
				? lz4CompressInto(this.#block, 0, size, out, start)
				: lz4CompressHighInto(this.#block, 0, size, out, start, this.#level);
		if (end - start < size) {
			view.setUint32(at, end - start, true);
			return end;
		}
		view.setUint32(at, STORED + size, true);
		out.set(this.#block.subarray(0, size), start);
		return start + size;
	}
}
