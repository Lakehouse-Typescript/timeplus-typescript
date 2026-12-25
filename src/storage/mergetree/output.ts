import { ByteWriter } from "../../common/bytes.ts";
import type { Files, OpenFile } from "../files.ts";
import { type FileChecksum, FileHasher } from "./checksums.ts";

/** Turns blocks of bytes into frames with a checksum and a header. */
export interface BlockCodec {
	/** The same for codecs that do the same. */
	readonly id: string;
	/** Appends the frame of some of the bytes. */
	compress(bytes: Uint8Array, start: number, end: number, output: ByteWriter): void;
}

const flushSize = 1 << 20;

/** Writes a new file and counts and hashes what goes into it. */
export class FileOutput {
	readonly path: string;
	readonly #files: Files;
	readonly #pending = new ByteWriter(4096);
	readonly #hasher = new FileHasher();
	#file: OpenFile | undefined;
	#size = 0;

	constructor(files: Files, path: string) {
		this.#files = files;
		this.path = path;
	}

	get size(): number {
		return this.#size;
	}

	append(bytes: Uint8Array): void {
		this.#size += bytes.length;
		this.#pending.append(bytes);
		if (this.#pending.length >= flushSize) this.#flush();
	}

	/** Appends a part of the bytes as a compressed block. */
	appendBlock(codec: BlockCodec, bytes: Uint8Array, start: number, end: number): void {
		const before = this.#pending.length;
		codec.compress(bytes, start, end, this.#pending);
		this.#size += this.#pending.length - before;
		if (this.#pending.length >= flushSize) this.#flush();
	}

	#flush(): void {
		this.#file ??= this.#files.open(this.path, "write");
		const bytes = this.#pending.view();
		this.#hasher.update(bytes);
		this.#file.append(bytes);
		this.#pending.clear();
	}

	finish(sync: boolean): FileChecksum {
		this.#flush();
		if (sync) this.#file!.sync();
		this.#file!.close();
		return { size: this.#size, hash: this.#hasher.digest() };
	}

	/** Closes the file without caring for its content. */
	abandon(): void {
		this.#file?.close();
	}
}

/** Collects bytes and appends them to a file as compressed blocks. */
export class CompressedOutput {
	/** Bytes that are not in a block yet. After writing to it call {@link settle}. */
	readonly buffer = new ByteWriter(1024);
	readonly #file: FileOutput;
	readonly #codec: BlockCodec;
	readonly #blockSize: number;
	readonly #hasher = new FileHasher();

	constructor(file: FileOutput, codec: BlockCodec, blockSize: number) {
		this.#file = file;
		this.#codec = codec;
		this.#blockSize = blockSize;
	}

	/** Bytes that wait in the buffer: where in the next block the next byte will be. */
	get offset(): number {
		return this.buffer.length;
	}

	/** Writes all blocks that are full. */
	settle(): void {
		if (this.buffer.length >= this.#blockSize) this.#write(this.buffer.length - (this.buffer.length % this.#blockSize));
	}

	/** Ends the current block. */
	next(): void {
		this.#write(this.buffer.length);
	}

	#write(length: number): void {
		const { buffer } = this;
		if (length === 0) return;
		const bytes = buffer.view();
		this.#hasher.update(bytes.subarray(0, length));
		for (let start = 0; start < length; start += this.#blockSize) {
			this.#file.appendBlock(this.#codec, bytes, start, Math.min(length, start + this.#blockSize));
		}
		const rest = buffer.length - length;
		buffer.bytes.copyWithin(0, length, buffer.length);
		buffer.length = rest;
	}

	/** Size and hash of what was written, before compression. */
	get checksum(): { size: number; hash: Uint8Array } {
		return { size: this.#hasher.size, hash: this.#hasher.digest() };
	}
}

/** A file whose content is compressed or not, such as marks and the primary key. */
export class MaybeCompressedOutput {
	readonly file: FileOutput;
	readonly #compressed: CompressedOutput | undefined;
	readonly #plain = new ByteWriter(1024);

	constructor(file: FileOutput, codec: BlockCodec | undefined, blockSize: number) {
		this.file = file;
		this.#compressed = codec && new CompressedOutput(file, codec, blockSize);
	}

	/** Bytes to be written. After writing to it call {@link settle}. */
	get buffer(): ByteWriter {
		return this.#compressed?.buffer ?? this.#plain;
	}

	settle(): void {
		if (this.#compressed) this.#compressed.settle();
		else if (this.#plain.length >= 65536) this.#flush();
	}

	#flush(): void {
		this.file.append(this.#plain.view());
		this.#plain.clear();
	}

	finish(sync: boolean): FileChecksum {
		if (!this.#compressed) {
			this.#flush();
			return this.file.finish(sync);
		}
		this.#compressed.next();
		return { ...this.file.finish(sync), uncompressed: this.#compressed.checksum };
	}
}
