import type { Block, Header } from "../../common/block.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { VERSION } from "../../common/version.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { ToArrow } from "../arrow/to-arrow.ts";
import { joinBlocks, OutputFormat } from "../output-format.ts";
import { type ChunkOptions, writeChunk } from "./chunk-writer.ts";
import { withFieldIds } from "./field-ids.ts";
import {
	type Codec,
	type ColumnChunk,
	columnChunk,
	type FileMetadata,
	fileMetadata,
	type RowGroup,
	type SchemaElement,
} from "./metadata.ts";
import { fullLeaf, Layout, leavesOf, noLevels, type Plan } from "./plan.ts";
import { writeStruct } from "./thrift.ts";

const codecOf: Readonly<Record<FormatSettings["parquet"]["compression"], Codec>> = {
	none: "UNCOMPRESSED",
	snappy: "SNAPPY",
	lz4: "LZ4_RAW",
	gzip: "GZIP",
	zstd: "ZSTD",
	brotli: "BROTLI",
};

/** Joins blocks into groups of rows that are large enough to be read in one go. */
class RowGroups {
	readonly #rows: number;
	readonly #bytes: number;
	#staged: Block[] = [];
	#stagedRows = 0;
	#stagedBytes = 0;

	constructor(rows: number, bytes: number) {
		this.#rows = Math.max(1, rows);
		this.#bytes = bytes;
	}

	/** Gives the groups that are complete with one more block. */
	*add(block: Block): Generator<Block> {
		if (block.rows > 0) {
			this.#staged.push(block);
			this.#stagedRows += block.rows;
			for (const { column } of block.columns) this.#stagedBytes += column.byteSize();
		}
		if (this.#stagedRows < this.#rows && this.#stagedBytes < this.#bytes) return;
		const rows = this.#stagedRows;
		const all = this.rest();
		if (!all) return;
		if (rows < 2 * this.#rows) {
			yield all;
			return;
		}
		// Groups become a little larger rather than leave a small one at the end.
		const size = Math.floor((rows - 1) / Math.floor(rows / this.#rows)) + 1;
		for (let start = 0; start < rows; start += size) yield all.slice(start, Math.min(rows, start + size));
	}

	/** Gives the rows that are left. */
	rest(): Block | undefined {
		const block = joinBlocks(this.#staged);
		this.clear();
		return block;
	}

	clear(): void {
		this.#staged = [];
		this.#stagedRows = 0;
		this.#stagedBytes = 0;
	}
}

/** Files of the columnar format of Apache Parquet. */
export class ParquetOutput extends OutputFormat {
	override readonly contentType = "application/octet-stream";
	override readonly processor = "ParquetBlockOutputFormat";
	readonly #plans: readonly Plan[];
	readonly #schema: readonly SchemaElement[];
	readonly #options: ChunkOptions;
	readonly #groups: RowGroups;
	#written: RowGroup[] = [];
	/** Bytes of the file before those that `output` holds. */
	#taken = 0;

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings);
		const { parquet } = settings;
		// The Arrow library has its own words for types that cannot be written.
		if (!parquet.useCustomEncoder)
			new ToArrow(header, { ...settings.arrow, ...parquet, lowCardinalityAsDictionary: false, format: "Parquet" });
		const layout = new Layout(parquet, header.length);
		this.#plans = header.map(({ name, type }) => layout.add(type, name));
		this.#schema = parquet.fieldIds ? withFieldIds(layout.schema, parquet.fieldIds) : layout.schema;
		this.#options = { codec: codecOf[parquet.compression], pageSize: parquet.dataPageSize, batchSize: parquet.batchSize };
		this.#groups = new RowGroups(parquet.rowGroupRows, parquet.rowGroupBytes);
	}

	protected override writePrefix(): void {
		this.output.text("PAR1");
	}

	override take(): Uint8Array {
		this.#taken += this.output.length;
		return super.take();
	}

	override reset(): void {
		super.reset();
		this.#groups.clear();
		this.#written = [];
		this.#taken = 0;
	}

	protected writeBlock(block: Block): void {
		for (const group of this.#groups.add(block)) this.#writeGroup(group);
	}

	#writeGroup(group: Block): void {
		const { output } = this;
		const columns: ColumnChunk[] = [];
		let byteSize = 0;
		let compressedSize = 0;
		for (const [i, plan] of this.#plans.entries()) {
			for (const leaf of leavesOf(plan, fullLeaf(group.columns[i]!.column.full()), noLevels)) {
				const start = this.#taken + output.length;
				const metadata = writeChunk(leaf, this.#options, output);
				metadata.dataPageOffset! += start;
				if (metadata.dictionaryPageOffset !== undefined) metadata.dictionaryPageOffset += start;
				const chunk: ColumnChunk = { fileOffset: start + metadata.compressedSize!, metadata };
				writeStruct(output, columnChunk, chunk);
				columns.push(chunk);
				byteSize += metadata.uncompressedSize!;
				compressedSize += metadata.compressedSize!;
			}
		}
		const first = columns[0]?.metadata;
		const fileOffset = first && (first.dictionaryPageOffset ?? first.dataPageOffset);
		this.#written.push({ columns, byteSize, rowCount: group.rows, ...(fileOffset !== undefined && { fileOffset }), compressedSize });
	}

	protected override writeEnd(): void {
		const rest = this.#groups.rest();
		if (rest) this.#writeGroup(rest);
		const metadata: FileMetadata = {
			version: 2,
			schema: [...this.#schema],
			rowCount: this.#written.reduce((sum, { rowCount }) => sum + rowCount!, 0),
			rowGroups: this.#written,
			createdBy: `proton v${VERSION}`,
			columnOrders: this.#schema.filter(({ childCount }) => childCount === undefined).map(() => ({ typeOrder: {} })),
		};
		const footer = new ByteWriter();
		writeStruct(footer, fileMetadata, metadata);
		this.output.append(footer.view());
		this.output.i32(footer.length);
		this.output.text("PAR1");
	}
}
