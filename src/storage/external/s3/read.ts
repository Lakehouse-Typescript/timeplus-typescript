import { Block, type Header, type NameAndType } from "../../../common/block.ts";
import { chooseCompressionMethod } from "../../../common/compression/index.ts";
import { DbError } from "../../../common/errors.ts";
import type { S3Client, S3Object } from "../../../connectors/s3/client.ts";
import type { S3Location } from "../../../connectors/s3/location.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { Operator } from "../../../processors/operator.ts";
import { FilterableSource, type PlanOutput } from "../../../processors/plan.ts";
import { PipelineModel } from "../../../processors/pipeline-model.ts";
import { types } from "../../../types/index.ts";
import { filterOf } from "../../filter-of.ts";
import type { DataPlace, FormatReading } from "../../formatted-rows.ts";
import { globToRegExp } from "../../globs.ts";
import { type ReadRequest, streamsOf } from "../../table.ts";
import { filterBlock, splitFilter } from "../../virtual-filter.ts";
import { asking } from "./requests.ts";

/** Reads files from a bucket. */

export interface S3Reading {
	readonly client: S3Client;
	readonly location: S3Location;
	/** Of one file, or a pattern for the keys of several. */
	readonly key: string;
	/** `compression_method` of the table. */
	readonly compression: string;
	readonly rows: FormatReading;
	readonly request: ReadRequest;
	/** `_path` and `_file`. */
	readonly virtuals: readonly NameAndType[];
}

const wildcard = /[*?{]/;

type File = Pick<S3Object, "key">;

export class ReadS3Step extends FilterableSource {
	readonly name = "ReadFromStorage";
	readonly #reading: S3Reading;
	/** Files that are known already, and those after them. */
	#first: { readonly files: readonly File[]; readonly rest: AsyncIterator<readonly File[]> } | undefined;
	#streams = 1;

	constructor(reading: S3Reading) {
		super();
		this.description = "S3";
		this.#reading = reading;
	}

	protected override computeOutput(): PlanOutput {
		return { header: this.#header, streaming: false };
	}

	get #header(): Header {
		return this.#reading.rows.header;
	}

	/** Names of files, a page at a time. Those that the query does not want are left out. */
	async *#files(context: QueryContext): AsyncGenerator<readonly File[], void> {
		const { client, location, key } = this.#reading;
		if (wildcard.test(client.bucket)) {
			throw new DbError("UNEXPECTED_EXPRESSION", "Expression can not have wildcards inside bucket name");
		}
		const signal = context.abort.signal;
		const start = key.search(wildcard);
		if (start < 0) {
			const [file] = await this.#wanted([{ key }], context);
			if (!file) return;
			const missing = (reason: string, status: number): string => `Failed to get object info: ${reason}. HTTP response code: ${status}`;
			const found = await asking(
				location,
				() => client.head(key, { signal }),
				(reason, { status }) => missing(reason, status),
			);
			if (!found) throw new DbError("S3_ERROR", missing("No response body.", 404));
			yield [file];
			return;
		}
		const pattern = key === "/**" ? undefined : globToRegExp(key);
		const prefix = key.slice(0, start);
		const pages = client.list(prefix, { signal });
		const place = `bucket '${client.bucket}' with prefix '${prefix}'`;
		for (;;) {
			const { done, value } = await asking(
				location,
				() => pages.next(),
				(reason, { code }) => `Could not list objects in ${place}, S3 exception: \`${code}\`, message: '${reason}'`,
			);
			if (done) return;
			yield await this.#wanted(pattern ? value.objects.filter((file) => pattern.test(file.key)) : value.objects, context);
		}
	}

	/** The files that conditions on `_path` and `_file` leave. */
	async #wanted(files: readonly File[], context: QueryContext): Promise<readonly File[]> {
		const { client, virtuals } = this.#reading;
		const filter = filterOf(this.filters, context);
		const own = filter && splitFilter(filter, new Set(virtuals.map(({ name }) => name)));
		if (!own || files.length === 0) return files;
		const paths = files.map(({ key }) => `${client.bucket}/${key}`);
		const names = paths.map((path) => path.slice(path.lastIndexOf("/") + 1));
		const columns = virtuals.map(({ name, type }) => ({ name, type, column: type.columnOf(name === "_file" ? names : paths) }));
		const places = { name: "", type: types.uint32, column: types.uint32.columnOf(files.keys()) };
		const left = await filterBlock(new Block([...columns, places], files.length), own, context);
		const { column } = left.columns.at(-1)!;
		return Array.from({ length: left.rows }, (_, row) => files[column.get(row) as number]!);
	}

	override async prepare(context: QueryContext): Promise<void> {
		const rest = this.#files(context);
		const { value } = await rest.next();
		const files = value ?? [];
		// An unknown method is noticed before anything is read.
		if (files[0]) chooseCompressionMethod(files[0].key, this.#reading.compression);
		this.#first = { files, rest };
		this.#streams = files.length > 1 ? Math.min(files.length, streamsOf(this.#reading.request)) : 1;
	}

	/** Files that are opened a little before they are read, so that nobody waits for each of them. */
	async *#places(context: QueryContext): AsyncGenerator<DataPlace, void> {
		const { client, location, compression } = this.#reading;
		const first = this.#first ?? { files: [], rest: this.#files(context) };
		this.#first = undefined;
		const signal = context.abort.signal;
		const opened: { readonly key: string; readonly bytes: Promise<ReadableStream<Uint8Array>> }[] = [];
		const open = ({ key }: File): void => {
			const failed = (reason: string): string => `${reason}: while reading key: ${key}, from bucket: ${client.bucket}`;
			const bytes = asking(location, () => client.open(key, { signal }), failed);
			bytes.catch(() => {});
			opened.push({ key, bytes });
		};
		const next = (): DataPlace => {
			const { key, bytes } = opened.shift()!;
			return {
				path: `${client.bucket}/${key}`,
				name: key,
				compression: chooseCompressionMethod(key, compression),
				open: async () => (await bytes) as unknown as AsyncIterable<Uint8Array>,
			};
		};
		try {
			for (let files = first.files; ; ) {
				for (const file of files) {
					open(file);
					if (opened.length > this.#streams) yield next();
				}
				const page = await first.rest.next();
				if (page.done) break;
				files = page.value;
			}
			while (opened.length > 0) yield next();
		} finally {
			for (const { bytes } of opened) bytes.then((stream) => stream.cancel()).catch(() => {});
		}
	}

	build(_inputs: readonly Operator[], context: QueryContext): Operator {
		return this.#reading.rows.source(this.#places(context), undefined, "S3");
	}

	override modelPipeline(): PipelineModel {
		const { request } = this.#reading;
		const spreads = request.context.settings.bool("parallelize_output_from_storages");
		return new PipelineModel(this.#header).source("S3", this.#streams).resize(Math.max(this.#streams, spreads ? streamsOf(request) : 0));
	}
}
