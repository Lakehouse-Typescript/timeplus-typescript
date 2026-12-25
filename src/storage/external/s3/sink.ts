import type { Header } from "../../../common/block.ts";
import type { CompressionMethod } from "../../../common/compression/index.ts";
import { DbError, toDbError } from "../../../common/errors.ts";
import type { S3Client } from "../../../connectors/s3/client.ts";
import type { S3Location } from "../../../connectors/s3/location.ts";
import type { UploadOptions } from "../../../connectors/s3/upload.ts";
import { sleep } from "../../../connectors/timing.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import type { FormatSettings } from "../../../serialization/index.ts";
import { type ByteSink, FormatSink } from "../../formatted-rows.ts";
import type { Sink } from "../../table.ts";
import { asking } from "./requests.ts";

export interface S3SinkOptions {
	readonly client: S3Client;
	readonly location: S3Location;
	/** Gives a key for a file, another one each time. */
	readonly nextKey: () => string;
	readonly header: Header;
	readonly format: string;
	readonly settings: FormatSettings;
	readonly compression: CompressionMethod;
	readonly upload: UploadOptions;
	/** Bytes from which on a file gets no more rows. */
	readonly enough: number;
	/** Seconds without new rows after which a file is done; 0 for never. */
	readonly patience: number;
	/** Asks for the size of each file once it is there. */
	readonly checks: boolean;
	readonly log: (message: string) => void;
	/** Called when a file is there. */
	finished?(file: WrittenFile): Promise<void>;
}

export interface WrittenFile {
	readonly key: string;
	readonly rows: number;
	readonly size: number;
}

/** Names that are used at the moment, so that two queries at the same time do not write the same file. */
const taken = new Set<string>();

/** Puts the time into a name: `a/b.csv.gz` becomes `a/b.20250102030405678.csv.gz`. */
export function keyAt(key: string, time: number): string {
	const at = key.includes(".") ? key.indexOf(".") : key.length;
	return `${key.slice(0, at)}.${new Date(time).toISOString().replace(/\D/g, "")}${key.slice(at)}`;
}

/** A file while it is written. */
class S3File implements ByteSink {
	size = 0;
	readonly key: string;
	readonly #options: S3SinkOptions;
	readonly #upload: ReturnType<S3Client["upload"]>;

	constructor(options: S3SinkOptions, key: string) {
		this.#options = options;
		this.key = key;
		this.#upload = options.client.upload(key, options.upload);
	}

	#run<Result>(work: () => Promise<Result>): Promise<Result> {
		const { location, client } = this.#options;
		return asking(location, work, (reason) => `Message: ${reason}, bucket ${client.bucket}, key ${this.key}, object size ${this.size}`);
	}

	write(bytes: Uint8Array): Promise<void> {
		this.size += bytes.length;
		return this.#run(() => this.#upload.write(bytes));
	}

	async finish(): Promise<void> {
		await this.#run(() => this.#upload.finish());
		const { checks, client } = this.#options;
		if (!checks) return;
		const { size } = (await this.#run(() => client.head(this.key))) ?? { size: 0 };
		if (size === this.size) return;
		const place = `Object ${this.key} from bucket ${client.bucket}`;
		const problem = `has unexpected size ${size} after upload, expected size ${this.size}`;
		throw new DbError("S3_ERROR", `${place} ${problem}, it's a bug in S3 or S3 API.`);
	}

	abort(): void {
		this.#upload.abort().catch(() => {});
	}
}

interface OpenFile {
	readonly sink: FormatSink;
	readonly file: S3File;
	rows: number;
	/** With the address of the server, as it stands in {@link taken}. */
	readonly name: string;
}

/** Writes rows to files. A file is there when it is large enough, or when no more rows come. */
export class S3Sink implements Sink {
	readonly header: Header;
	readonly #options: S3SinkOptions;
	#current: OpenFile | undefined;
	/** What is done at the moment. The next thing waits for it. */
	#last: Promise<void> = Promise.resolve();
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** A file could not be written while there was nobody to tell. */
	#error: unknown;
	#hasEnded = false;

	constructor(options: S3SinkOptions) {
		this.header = options.header;
		this.#options = options;
	}

	#next(work: () => Promise<void>): Promise<void> {
		clearTimeout(this.#timer);
		const run = this.#last.then(() => {
			if (this.#error !== undefined) throw this.#error;
			return work();
		});
		this.#last = run.catch(() => {});
		return run;
	}

	async write(chunk: Chunk): Promise<void> {
		if (chunk.rows === 0) return;
		const { enough, patience } = this.#options;
		await this.#next(async () => {
			if (this.#current && this.#current.file.size >= enough && this.#current.file.size > 0) await this.#finishFile();
			this.#current ??= await this.#open();
			this.#current.rows += chunk.rows;
			await this.#current.sink.write(chunk);
		});
		if (patience > 0 && !this.#hasEnded) this.#timer = setTimeout(() => this.#rest(), patience * 1000);
	}

	#rest(): void {
		this.#next(() => this.#finishFile()).catch((error) => {
			this.#error ??= error;
			this.#options.log(`Failed to finish a file: ${toDbError(error).message}`);
		});
	}

	async #open(): Promise<OpenFile> {
		const { client, location, nextKey, header, format, settings, compression } = this.#options;
		for (;;) {
			const own = nextKey();
			const name = `${location.endpoint}/${client.bucket}/${own}`;
			if (taken.has(name)) {
				await sleep(1);
				continue;
			}
			taken.add(name);
			try {
				const found = await asking(
					location,
					() => client.head(own),
					(reason) => `Failed to check existence of key ${own} in bucket ${client.bucket}: ${reason}`,
				);
				if (!found) {
					const file = new S3File(this.#options, own);
					return { sink: new FormatSink(header, format, settings, file, { compression, level: 3 }), file, rows: 0, name };
				}
			} catch (error) {
				taken.delete(name);
				throw error;
			}
			taken.delete(name);
		}
	}

	async #finishFile(): Promise<void> {
		const current = this.#current;
		if (!current) return;
		this.#current = undefined;
		try {
			await current.sink.finish();
		} catch (error) {
			current.sink.abort(error);
			throw error;
		} finally {
			taken.delete(current.name);
		}
		const { rows, file } = current;
		await this.#options.finished?.({ key: file.key, rows, size: file.size });
	}

	async finish(): Promise<void> {
		this.#hasEnded = true;
		await this.#next(() => this.#finishFile());
	}

	/** Rows of a query that somebody has ended stay, as they would if they had come a little earlier. */
	abort(error: unknown): void {
		this.#hasEnded = true;
		const isStopped = toDbError(error).codeName === "QUERY_WAS_CANCELLED";
		this.#next(async () => {
			if (isStopped) return this.#finishFile();
			this.#current?.sink.abort(error);
			if (this.#current) taken.delete(this.#current.name);
			this.#current = undefined;
		}).catch((failure) => this.#options.log(`Failed to finish a file: ${toDbError(failure).message}`));
	}
}
