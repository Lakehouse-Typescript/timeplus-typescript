import { DbError } from "../../../common/errors.ts";
import { type S3Client, S3Error } from "../../../connectors/s3/client.ts";
import type { UploadOptions } from "../../../connectors/s3/upload.ts";
import { networkError } from "../../http.ts";
import {
	type Attributes,
	type CopyOptions,
	type ListedObject,
	type ObjectFacts,
	type ObjectStorage,
	type ObjectWriter,
	randomLetters,
	type StoredObject,
} from "./storage.ts";

/** Headers with attributes start like this. */
const ATTRIBUTE = "x-amz-meta-";

export interface S3StorageOptions {
	readonly client: S3Client;
	readonly prefix: string;
	/** The address in messages. */
	readonly endpoint: string;
	/** How large objects are cut into parts. */
	readonly upload?: UploadOptions | undefined;
}

/** Keeps objects in a bucket of S3. */
export class S3Storage implements ObjectStorage {
	readonly kind = "S3";
	readonly prefix: string;
	readonly #client: S3Client;
	readonly #endpoint: string;
	readonly #upload: UploadOptions | undefined;

	constructor({ client, prefix, endpoint, upload }: S3StorageOptions) {
		this.#client = client;
		this.prefix = prefix;
		this.#endpoint = endpoint;
		this.#upload = upload;
	}

	/** Runs something and says in the words of the server what goes wrong. */
	async #run<Result>(work: () => Promise<Result>, text: (reason: string, code: string) => string): Promise<Result> {
		try {
			return await work();
		} catch (error) {
			if (!(error instanceof S3Error)) throw error;
			const reason = error.status === 0 && error.cause ? networkError(error.cause, this.#endpoint).display() : error.message;
			throw new DbError("S3_ERROR", text(reason, error.code), { cause: error });
		}
	}

	read({ key, size }: StoredObject, start: number, end: number): Promise<Uint8Array> {
		return this.#run(
			() => this.#client.get(key, start === 0 && end === size ? {} : { start, end }),
			(reason) => `${reason}: while reading key: ${key}, from bucket: ${this.#client.bucket}`,
		);
	}

	#writing<Result>(key: string, size: () => number, work: () => Promise<Result>): Promise<Result> {
		return this.#run(work, (reason) => `Message: ${reason}, bucket ${this.#client.bucket}, key ${key}, object size ${size()}`);
	}

	get bucket(): string {
		return this.#client.bucket;
	}

	/** How new objects are sent, with their attributes as headers. */
	#uploadWith(attributes: Attributes | undefined): UploadOptions | undefined {
		if (!attributes) return this.#upload;
		const own = Object.entries(attributes).map(([name, value]) => [ATTRIBUTE + name, value] as const);
		return { ...this.#upload, headers: [...(this.#upload?.headers ?? []), ...own] };
	}

	write(key: string, bytes: Uint8Array, attributes?: Attributes): Promise<void> {
		return this.#writing(
			key,
			() => bytes.length,
			() => this.#client.put(key, bytes, this.#uploadWith(attributes)),
		);
	}

	create(key: string, attributes?: Attributes): ObjectWriter {
		const upload = this.#client.upload(key, this.#uploadWith(attributes));
		let written = 0;
		const size = (): number => written;
		return {
			write: (bytes) => {
				written += bytes.length;
				return this.#writing(key, size, () => upload.write(bytes));
			},
			finish: () => this.#writing(key, size, () => upload.finish()),
			abort: () => upload.abort(),
		};
	}

	copy(from: string, to: string, { attributes, source }: CopyOptions = {}): Promise<void> {
		const { headers = [] } = this.#uploadWith(attributes) ?? {};
		const all = attributes ? [["x-amz-metadata-directive", "REPLACE"] as const, ...headers] : headers;
		return this.#run(
			() => this.#client.copy(from, to, { headers: all, source: source instanceof S3Storage ? source.#client : undefined }),
			(reason) => `Message: ${reason}, Key: ${to}, Bucket: ${this.#client.bucket}`,
		);
	}

	remove(keys: readonly string[]): Promise<void> {
		return this.#run(
			() => this.#client.deleteMany(keys),
			(reason) => `Message: ${reason}, bucket ${this.#client.bucket}, keys ${keys.slice(0, 3).join(", ")}`,
		);
	}

	list(prefix: string): Promise<ListedObject[]> {
		return this.#run(
			async () => {
				const found: ListedObject[] = [];
				for await (const { objects } of this.#client.list(prefix)) found.push(...objects);
				return found;
			},
			(reason, code) =>
				`Could not list objects in bucket '${this.#client.bucket}' with prefix '${prefix}', S3 exception: \`${code}\`, message: '${reason}'`,
		);
	}

	has(prefix: string): Promise<boolean> {
		return this.#run(
			async () => {
				for await (const { objects } of this.#client.list(prefix, { most: 1 })) if (objects.length > 0) return true;
				return false;
			},
			(reason) => `Could not list objects in bucket '${this.bucket}' with prefix '${prefix}': ${reason}`,
		);
	}

	about(key: string): Promise<ObjectFacts | undefined> {
		return this.#run(
			() => this.#client.head(key),
			(reason) => `Failed to get object info: ${reason}: while reading ${key}`,
		);
	}

	ofBucket(bucket: string): S3Storage {
		return new S3Storage({ client: this.#client.ofBucket(bucket), prefix: this.prefix, endpoint: this.#endpoint, upload: this.#upload });
	}

	/** Different first letters spread the objects over the machines of the service. */
	newKey(): string {
		return `${this.prefix}${randomLetters(3)}/${randomLetters(29)}`;
	}
}
