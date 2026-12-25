import { Block, type Header } from "../../common/block.ts";
import { type OutputFormat, RowOutputFormat } from "../../formats/output-format.ts";
import { createOutput } from "../../formats/registry.ts";
import { changeFormatSettings, type FormatSettings } from "../../serialization/index.ts";

/** Writes rows as messages. */

/** Gets the bytes of a message, which are gone after the call, and the number of its rows. A promise makes the next one wait. */
export type SendMessage = (message: Uint8Array, rows: number) => Promise<void> | undefined;

export interface MessageLimits {
	readonly rows: number;
	/** 0 if there is no limit. */
	readonly bytes: number;
}

export class MessageOutput {
	readonly #header: Header;
	readonly #output: OutputFormat;
	readonly #limits: MessageLimits;

	constructor(header: Header, format: string, settings: FormatSettings, limits: MessageLimits) {
		this.#header = header;
		this.#output = createOutput(format, header, changeFormatSettings(settings, { protobuf: { allowsManyRows: true } }));
		this.#limits = { rows: Math.max(1, limits.rows), bytes: limits.bytes || Number.POSITIVE_INFINITY };
	}

	/** Sends all rows of a block, of which only the columns for messages are used. No message has rows of several blocks. */
	async write(block: Block, send: SendMessage): Promise<void> {
		const output = this.#output;
		if (this.#header.length === 0) return;
		const content = new Block(
			this.#header.map(({ name }) => block.find(name)!),
			block.rows,
		);
		if (output instanceof RowOutputFormat) await this.#writeRows(output, content, send);
		else await this.#writeBlocks(output, content, send);
	}

	async #writeRows(output: RowOutputFormat, block: Block, send: SendMessage): Promise<void> {
		const { rows: mostRows, bytes: mostBytes } = this.#limits;
		const columns = block.columns.map(({ column }) => column.full());
		for (let row = 0; row < block.rows; ) {
			let rows = 0;
			if (mostRows === 1) {
				output.writeOnly(columns, row++);
				rows = 1;
			} else {
				output.reset();
				for (; row < block.rows && rows < mostRows && output.output.length < mostBytes; rows++) output.writeNext(columns, row++);
				output.finish();
			}
			const full = send(output.output.bytes.subarray(0, output.output.length), rows);
			if (full) await full;
		}
		output.reset();
	}

	/** For formats that need all rows of a message at once. */
	async #writeBlocks(output: OutputFormat, block: Block, send: SendMessage): Promise<void> {
		const { rows: most, bytes } = this.#limits;
		const size = block.columns.reduce((sum, { column }) => sum + column.byteSize(), 0);
		const step = Math.max(1, Math.min(most, size > bytes ? Math.floor((block.rows * bytes) / size) : block.rows));
		for (let start = 0; start < block.rows; start += step) {
			const part = block.rows <= step ? block : block.slice(start, Math.min(start + step, block.rows));
			output.reset();
			output.write(part);
			output.finish();
			const full = send(output.take(), part.rows);
			if (full) await full;
		}
	}
}
