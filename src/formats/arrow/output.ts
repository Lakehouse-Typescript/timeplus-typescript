import type { Block, Header } from "../../common/block.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { OutputFormat } from "../output-format.ts";
import { ArrowWriter } from "./ipc-writer.ts";
import { ToArrow } from "./to-arrow.ts";

/** Larger blocks make several batches. */
const MOST_ROWS = 1_000_000;

/** Files or streams of batches, one for each block. */
export class ArrowOutput extends OutputFormat {
	override readonly contentType = "application/octet-stream";
	override readonly processor = "ArrowBlockOutputFormat";
	readonly #isStream: boolean;
	#arrays: ToArrow | undefined;
	#writer: ArrowWriter | undefined;
	/** Bytes before those that `output` holds. */
	#taken = 0;

	constructor(header: Header, settings: FormatSettings, isStream: boolean) {
		super(header, settings);
		this.#isStream = isStream;
	}

	#open(): { arrays: ToArrow; writer: ArrowWriter } {
		const { arrow } = this.settings;
		this.#arrays ??= new ToArrow(this.header, { ...arrow, format: "Arrow" });
		this.#writer ??= new ArrowWriter(this.output, this.#arrays.fields, !this.#isStream, arrow.compression, () => this.#taken);
		return { arrays: this.#arrays, writer: this.#writer };
	}

	override take(): Uint8Array {
		this.#taken += this.output.length;
		return super.take();
	}

	override reset(): void {
		super.reset();
		this.#writer = undefined;
		this.#arrays = undefined;
		this.#taken = 0;
	}

	protected writeBlock(block: Block): void {
		const { arrays, writer } = this.#open();
		writer.write(arrays.convert(block.columns.map(({ column }) => column)), block.rows, MOST_ROWS);
	}

	protected override writeEnd(): void {
		this.#open().writer.finish();
	}
}
