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
	/** Rows of several blocks can be in one message, whose end is a limit or {@link MessageOutput.flush}. Does not count for all formats. */
	readonly gathers?: boolean;
}

export class MessageOutput {
	readonly #header: Header;
	readonly #makeOutput: () => OutputFormat;
	#output: OutputFormat;
	readonly #limits: MessageLimits;
	/** The rows of the message that is not sent yet. */
	#rows = 0;
	/** Its size at the end of each block, added up: that is how it is held against the limit. */
	#sizes = 0;

	constructor(header: Header, format: string, settings: FormatSettings, limits: MessageLimits) {
		this.#header = header;
		const formatSettings = changeFormatSettings(settings, { protobuf: { allowsManyRows: true } });
		this.#makeOutput = () => createOutput(format, header, formatSettings);
		this.#output = this.#makeOutput();
		this.#limits = { ...limits, rows: Math.max(1, limits.rows), bytes: limits.bytes || Number.POSITIVE_INFINITY };
	}

	/** Sends the rows of a block, of which only the columns for messages are used. */
	async write(block: Block, send: SendMessage): Promise<void> {
		const output = this.#output;
		if (this.#header.length === 0) return;
		const content = new Block(
			this.#header.map(({ name }) => block.find(name)!),
			block.rows,
		);
		if (output instanceof RowOutputFormat) await (this.#limits.gathers ? this.#gather : this.#writeRows).call(this, output, content, send);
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

	async #gather(first: RowOutputFormat, block: Block, send: SendMessage): Promise<void> {
		let output = first;
		const { rows: mostRows, bytes: mostBytes } = this.#limits;
		const columns = block.columns.map(({ column }) => column.full());
		for (let row = 0; row < block.rows; ) {
			const isFull = (): boolean => this.#rows >= mostRows || this.#sizes + output.output.length >= mostBytes;
			for (; row < block.rows && !isFull(); this.#rows++) output.writeNext(columns, row++);
			if (isFull()) {
				await this.flush(send);
				output = this.#output as RowOutputFormat;
			} else this.#sizes += output.output.length;
		}
	}

	/** Sends the rows that wait for more. */
	async flush(send: SendMessage): Promise<void> {
		if (this.#rows === 0) return;
		const output = this.#output;
		output.finish();
		await send(output.output.bytes.subarray(0, output.output.length), this.#rows);
		// Not a reset, which lets the names of rows in JSONObjectEachRow go on.
		this.#output = this.#makeOutput();
		this.#rows = 0;
		this.#sizes = 0;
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
