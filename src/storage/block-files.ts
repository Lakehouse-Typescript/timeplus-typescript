import { Block, type Header } from "../common/block.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { BlockCompressor, BlockDecompressor } from "../common/compression/index.ts";
import { NativeReader, NativeWriter } from "../formats/native.ts";
import type { Files, OpenFile } from "./files.ts";
import { settled } from "./remote-files.ts";
import type { Sink } from "./table.ts";

/** The rows of one `INSERT` on their way to disk. */
class BlockFile {
	readonly #files: Files;
	readonly #temporary: string;
	readonly #path: string;
	readonly #file: OpenFile;
	readonly #output = new ByteWriter(4096);
	readonly #writer = new NativeWriter(this.#output);
	readonly #compressor = new BlockCompressor();

	constructor(files: Files, temporary: string, path: string) {
		this.#files = files;
		this.#temporary = temporary;
		this.#path = path;
		files.remove(temporary);
		this.#file = files.open(temporary, "write");
	}

	write(block: Block): void {
		this.#writer.write(block);
		this.#file.append(this.#compressor.push(this.#output.view()));
		this.#output.clear();
	}

	finish(): void {
		this.#file.append(this.#compressor.finish());
		this.#file.close();
		this.#files.rename(this.#temporary, this.#path);
	}

	abort(): void {
		this.#file.close();
		this.#files.remove(this.#temporary);
	}
}

const numberOf = (name: string): number => Number(/^(\d+)\.bin$/.exec(name)?.[1] ?? 0);

/** Keeps the blocks of a table that has its rows in memory, so that they are there again after a restart. */
export class BlockFiles {
	readonly #files: Files;
	readonly #path: string;
	/** Without it nothing is written. */
	readonly #persistent: boolean;
	#last = 0;

	constructor(files: Files, path: string, persistent: boolean) {
		this.#files = files;
		this.#path = path;
		this.#persistent = persistent;
	}

	/** Names of the files, in the order in which they were written. */
	#names(): string[] {
		return this.#files
			.list(this.#path)
			.filter((name) => numberOf(name) > 0)
			.sort((a, b) => numberOf(a) - numberOf(b));
	}

	/** Hands out all blocks that were kept. */
	load(take: (block: Block) => void): void {
		this.#files.makeFolder(`${this.#path}/tmp`);
		for (const name of this.#names()) {
			this.#last = Math.max(this.#last, numberOf(name));
			const input = new ByteReader(new BlockDecompressor().push(this.#files.read(`${this.#path}/${name}`)));
			const reader = new NativeReader();
			for (let block = reader.read(input); block; block = reader.read(input)) take(block);
		}
	}

	/** Gives the blocks of an `INSERT` to the table and writes them down. */
	sink(header: Header, take: (block: Block) => void): Sink {
		const name = `${++this.#last}.bin`;
		const file = this.#persistent ? new BlockFile(this.#files, `${this.#path}/tmp/${name}`, `${this.#path}/${name}`) : undefined;
		return {
			header,
			write: ({ columns, rows }) => {
				if (rows === 0) return;
				const block = new Block(
					header.map((column, i) => ({ ...column, column: columns[i]!.full() })),
					rows,
				);
				take(block);
				file?.write(block);
			},
			finish: () => {
				file?.finish();
				return this.settled();
			},
			abort: () => file?.abort(),
		};
	}

	/** Puts one file with these blocks in the place of all that are there. */
	replace(blocks: Iterable<Block>): void {
		this.#last = 1;
		if (!this.#persistent) return;
		const file = new BlockFile(this.#files, `${this.#path}/tmp/mut.bin`, `${this.#path}/1.bin`);
		for (const block of blocks) file.write(block);
		for (const name of this.#names()) this.#files.remove(`${this.#path}/${name}`);
		file.finish();
	}

	/** Waits until all that was written is safe. Gives nothing if there is no need to wait. */
	settled(): Promise<void> | undefined {
		return settled([{ files: this.#files, path: this.#path }]);
	}

	clear(): void {
		this.#last = 0;
		this.#files.remove(this.#path);
		this.#files.makeFolder(`${this.#path}/tmp`);
	}

	drop(): void {
		this.#files.remove(this.#path);
	}
}
