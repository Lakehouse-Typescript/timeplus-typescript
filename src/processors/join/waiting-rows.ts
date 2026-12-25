import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { ColumnCodec } from "../../serialization/column-codec.ts";
import type { TemporaryData, TemporaryFile } from "../../storage/temporary-data.ts";

export interface RowsBlock {
	readonly columns: readonly Column[];
	readonly rows: number;
}

/** Blocks of rows that a join needs later. They are read in the order in which they were written, each once. */
export interface WaitingRows {
	readonly empty: boolean;
	write(block: RowsBlock): void;
	read(): RowsBlock | undefined;
}

/** Makes places for rows with the same columns. */
export type MakeWaitingRows = () => WaitingRows;

/** Gives places in files, or in memory where there is no disk. */
export function waitingRows(header: Header, data: TemporaryData | undefined): MakeWaitingRows {
	const codec = new ColumnCodec(header.map(({ type }) => type));
	return data ? () => new RowsInFile(data, codec) : () => new RowsInMemory(codec);
}

/** Keeps the rows as they would be in a file, so that they are the same when they come back. */
class RowsInMemory implements WaitingRows {
	readonly #codec: ColumnCodec;
	#blocks: { readonly bytes: Uint8Array; readonly rows: number }[] = [];
	#next = 0;
	#wasWritten = false;

	constructor(codec: ColumnCodec) {
		this.#codec = codec;
	}

	get empty(): boolean {
		return !this.#wasWritten;
	}

	write({ columns, rows }: RowsBlock): void {
		this.#wasWritten = true;
		const output = new ByteWriter();
		this.#codec.write(output, columns, 0, rows);
		this.#blocks.push({ bytes: output.view().slice(), rows });
	}

	read(): RowsBlock | undefined {
		const block = this.#blocks[this.#next];
		if (!block) {
			this.#blocks = [];
			return undefined;
		}
		delete this.#blocks[this.#next++];
		return { columns: this.#codec.read(new ByteReader(block.bytes), block.rows), rows: block.rows };
	}
}

class RowsInFile implements WaitingRows {
	readonly #codec: ColumnCodec;
	readonly #file: TemporaryFile;
	#wasWritten = false;

	constructor(data: TemporaryData, codec: ColumnCodec) {
		this.#codec = codec;
		this.#file = data.create(0);
	}

	get empty(): boolean {
		return !this.#wasWritten;
	}

	write({ columns, rows }: RowsBlock): void {
		this.#wasWritten = true;
		this.#file.write(rows, (output) => this.#codec.write(output, columns, 0, rows));
	}

	read(): RowsBlock | undefined {
		const block = this.#file.read();
		return block && { columns: this.#codec.read(block.input, block.rows), rows: block.rows };
	}
}
