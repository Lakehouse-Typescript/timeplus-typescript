import type { Header } from "../../../common/block.ts";
import type { ByteString } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import { S3Error } from "../../../connectors/s3/client.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { Operator } from "../../../processors/operator.ts";
import { PipelineModel } from "../../../processors/pipeline-model.ts";
import { FilterableSource, type PlanOutput } from "../../../processors/plan.ts";
import type { FormatReading } from "../../formatted-rows.ts";
import { type ReadRequest, streamsOf } from "../../table.ts";
import { asking, openAhead } from "../s3/requests.ts";
import type { TableFiles } from "./files.ts";
import { type ManifestFile, readManifest, readManifestList } from "./manifests.ts";
import type { TableMetadata } from "./metadata.ts";

/** Reads the rows that a table has at the moment. */

export interface IcebergReading {
	/** Name of the table's engine. */
	readonly kind: string;
	readonly files: TableFiles;
	readonly rows: FormatReading;
	readonly request: ReadRequest;
	/** Asks what the table is like now. */
	readonly metadata: () => Promise<TableMetadata>;
	readonly log: (message: string) => void;
}

export class ReadIcebergStep extends FilterableSource {
	readonly name = "ReadFromStorage";
	readonly #reading: IcebergReading;
	#manifests: readonly ManifestFile[] = [];

	constructor(reading: IcebergReading) {
		super();
		this.description = reading.kind;
		this.#reading = reading;
	}

	get #header(): Header {
		return this.#reading.rows.header;
	}

	protected override computeOutput(): PlanOutput {
		return { header: this.#header, streaming: false };
	}

	override async prepare(): Promise<void> {
		const { files, metadata } = this.#reading;
		const { snapshot } = await metadata();
		this.#manifests = snapshot ? readManifestList(await files.read(snapshot.manifestList)) : [];
	}

	/** Addresses of the files with rows. */
	async *#files(): AsyncGenerator<ByteString, void> {
		const { files, log } = this.#reading;
		for (const { manifest_path: address } of this.#manifests) {
			for (const { path, format, hasRows, isGone } of readManifest(await files.read(address))) {
				if (isGone) continue;
				if (!hasRows) {
					log(`Rows that ${path} deletes are still read`);
					continue;
				}
				if (path === "") throw new DbError("ICEBERG_CATALOG_ERROR", "Data file has empty file_path");
				if (format.toLowerCase() !== "parquet") {
					throw new DbError("NOT_IMPLEMENTED", `Data file ${path} has unsupported format ${format}`);
				}
				yield path;
			}
		}
	}

	/** Undefined if the file is gone, which happens when old ones are cleaned up. */
	async #open(address: ByteString, signal: AbortSignal): Promise<ReadableStream<Uint8Array> | undefined> {
		const { files, log } = this.#reading;
		const { client, location, key } = files.place(address);
		try {
			return await asking(
				location,
				() => client.open(key, { signal }),
				(reason) => `${reason}: while reading key: ${key}, from bucket: ${client.bucket}`,
			);
		} catch (error) {
			if (!(error instanceof DbError && error.cause instanceof S3Error && error.cause.status === 404)) throw error;
			log(`Data file ${address} does not exist, skipped`);
			return undefined;
		}
	}

	build(_inputs: readonly Operator[], { abort: { signal } }: QueryContext): Operator {
		const { rows, kind, request } = this.#reading;
		const open = (address: ByteString): Promise<ReadableStream<Uint8Array> | undefined> => this.#open(address, signal);
		const places = openAhead(this.#files(), streamsOf(request), open, (path) => ({ path, compression: "none" }));
		return rows.source(places, undefined, kind);
	}

	override modelPipeline(): PipelineModel {
		const { kind, request } = this.#reading;
		const model = new PipelineModel(this.#header);
		return this.#manifests.length > 0 ? model.source(kind, streamsOf(request)) : model.source("NullSource", 1);
	}
}
