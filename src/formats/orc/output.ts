import type { Block } from "../../common/block.ts";
import { decodeLowCardinality, withoutLowCardinality } from "../low-cardinality.ts";
import { OutputFormat } from "../output-format.ts";
import { codecs } from "./blocks.ts";
import { StructWriter } from "./column-writers.ts";
import { typeKinds } from "./file.ts";
import {
	type ColumnStatistics,
	footerFields,
	metadataFields,
	postScriptFields,
	type StreamInformation,
	type StripeInformation,
	stripeFooterFields,
	writeMessage,
} from "./messages.ts";
import { BLOCK_SIZE, packMessage } from "./out-stream.ts";

const MAGIC = "ORC";
/** The index tells where every so many rows begin. */
const INDEX_STRIDE = 10_000;
/** The bytes from which on a stripe is complete. */
const STRIPE_SIZE = 64 << 20;
/** The library whose files these are like. Its version is empty in the files of Proton. */
const WRITER = 1;
const WRITER_VERSION = 6;
const SOFTWARE_VERSION = "";

/** Files of the columnar format of Apache ORC. */
export class OrcOutput extends OutputFormat {
	override readonly contentType = "application/octet-stream";
	override readonly processor = "ORCBlockOutputFormat";
	#table: StructWriter | undefined;
	#stripes: StripeInformation[] = [];
	#statistics: { columns: ColumnStatistics[] }[] = [];
	#stripeRows = 0;
	/** Rows since the last entry of the index. */
	#indexRows = 0;
	/** Bytes of the file before those that `output` holds. */
	#taken = 0;

	get #writer(): StructWriter {
		if (this.#table) return this.#table;
		const { compression, stringAsString } = this.settings.orc;
		let ids = 0;
		const types = this.header.map(({ type }) => withoutLowCardinality(type));
		const names = this.header.map(({ name }) => name);
		this.#table = new StructWriter({ codec: compression, stringAsString, nextId: () => ids++ }, types, names);
		this.output.text(MAGIC);
		return this.#table;
	}

	override take(): Uint8Array {
		this.#taken += this.output.length;
		return super.take();
	}

	override reset(): void {
		super.reset();
		this.#table = undefined;
		this.#stripes = [];
		this.#statistics = [];
		this.#stripeRows = 0;
		this.#indexRows = 0;
		this.#taken = 0;
	}

	protected writeBlock({ columns, rows }: Block): void {
		const table = this.#writer;
		table.openAll(columns.map(({ column }) => decodeLowCardinality(column.full())));
		for (let row = 0; row < rows; ) {
			const count = Math.min(rows - row, INDEX_STRIDE - this.#indexRows);
			table.add(row, row + count);
			row += count;
			this.#indexRows += count;
			if (this.#indexRows === INDEX_STRIDE) this.#endIndexed();
		}
		this.#stripeRows += rows;
		if (table.size >= STRIPE_SIZE) this.#endStripe();
	}

	#endIndexed(): void {
		this.#writer.addIndexEntry();
		this.#indexRows = 0;
	}

	#endStripe(): void {
		const { output } = this;
		const table = this.#writer;
		if (this.#indexRows > 0) this.#endIndexed();
		const start = output.length;
		const streams: StreamInformation[] = [];
		table.writeIndex(output, streams);
		const data = output.length;
		table.writeStreams(output, streams);
		const footer = output.length;
		const all = [...table.all()];
		const columns = all.map(({ encoding }) => ({ kind: encoding, dictionarySize: 0 }));
		const footerLength = packMessage(
			output,
			this.settings.orc.compression,
			{ streams, columns, writerTimezone: "GMT" },
			stripeFooterFields,
		);
		this.#stripes.push({
			offset: this.#taken + start,
			indexLength: data - start,
			dataLength: footer - data,
			footerLength,
			numberOfRows: this.#stripeRows,
		});
		this.#statistics.push({ columns: all.map((column) => column.endStripe()) });
		this.#stripeRows = 0;
	}

	protected override writeEnd(): void {
		const { output } = this;
		const { compression } = this.settings.orc;
		const table = this.#writer;
		if (this.#stripeRows > 0) this.#endStripe();
		const contentLength = this.#taken + output.length - MAGIC.length;
		const metadataLength = packMessage(output, compression, { stripes: this.#statistics }, metadataFields);
		const all = [...table.all()];
		const footer = {
			headerLength: MAGIC.length,
			contentLength,
			stripes: this.#stripes,
			types: all.map((column) => ({ ...column.type(), kind: typeKinds.indexOf(column.kind) })),
			numberOfRows: this.#stripes.reduce((sum, { numberOfRows }) => sum + numberOfRows!, 0),
			statistics: all.map((column) => column.fileStatistics()),
			rowIndexStride: INDEX_STRIDE,
			writer: WRITER,
			softwareVersion: SOFTWARE_VERSION,
		};
		const footerLength = packMessage(output, compression, footer, footerFields);
		const start = output.length;
		const postScript = {
			footerLength,
			compression: codecs.indexOf(compression),
			compressionBlockSize: BLOCK_SIZE,
			version: [0, 12],
			metadataLength,
			writerVersion: WRITER_VERSION,
			magic: MAGIC,
		};
		writeMessage(output, postScript, postScriptFields);
		output.u8(output.length - start);
	}
}
