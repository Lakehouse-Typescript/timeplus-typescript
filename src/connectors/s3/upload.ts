import type { NewObject, S3Client } from "./client.ts";

/** Writes an object of any size: a small one at once, a large one in parts, some of them at the same time. */

export interface UploadOptions extends NewObject {
	/** Objects up to this size are sent at once. It is also the size of the first part of a larger one. */
	readonly mostAtOnce?: number | undefined;
	/** Bytes of a part. Each time after `growsAfter` parts, it is `growsBy` times as much. */
	readonly partSize?: number | undefined;
	/** All parts have this size, also the first one. */
	readonly exactPartSize?: number | undefined;
	readonly mostPartSize?: number | undefined;
	readonly growsAfter?: number | undefined;
	readonly growsBy?: number | undefined;
	/** So many parts are on their way at the same time. They stay in memory for so long. */
	readonly parallel?: number | undefined;
}

const MiB = 2 ** 20;

export class S3Upload {
	readonly #client: S3Client;
	readonly #key: string;
	readonly #options: UploadOptions;
	readonly #stop = new AbortController();
	readonly #mostAtOnce: number;
	/** Of the part that waits. */
	#partSize: number;
	/** What waits to be sent. */
	#bytes = new Uint8Array(64 * 1024);
	#length = 0;
	#id: Promise<string> | undefined;
	readonly #etags: string[] = [];
	#parts = 0;
	readonly #running = new Set<Promise<void>>();
	#error: unknown;
	#hasEnded = false;

	constructor(client: S3Client, key: string, options: UploadOptions) {
		this.#client = client;
		this.#key = key;
		this.#options = options;
		const { mostAtOnce = 32 * MiB, partSize = 16 * MiB, exactPartSize } = options;
		this.#mostAtOnce = mostAtOnce;
		this.#partSize = Math.max(1, exactPartSize || Math.max(mostAtOnce, partSize));
		const { signal } = options;
		if (signal?.aborted) this.#stop.abort(signal.reason);
		else signal?.addEventListener("abort", () => this.#stop.abort(signal.reason), { once: true, signal: this.#stop.signal });
	}

	/** Takes more bytes, which are copied. Done when there is room for the next ones. */
	async write(bytes: Uint8Array): Promise<void> {
		if (this.#hasEnded) throw new Error("The upload has ended");
		for (let at = 0; at < bytes.length; ) {
			if (this.#error) throw this.#error;
			// A full part waits for more, since it may be the whole object.
			if (this.#length === this.#partSize) await this.#sendPart();
			const piece = bytes.subarray(at, at + this.#partSize - this.#length);
			this.#append(piece);
			at += piece.length;
		}
	}

	#append(piece: Uint8Array): void {
		const size = this.#length + piece.length;
		if (size > this.#bytes.length) {
			const larger = new Uint8Array(Math.max(size, 2 * this.#bytes.length));
			larger.set(this.#bytes.subarray(0, this.#length));
			this.#bytes = larger;
		}
		this.#bytes.set(piece, this.#length);
		this.#length = size;
	}

	/** Sends what waits as the next part. */
	async #sendPart(): Promise<void> {
		this.#id ??= this.#client.startParts(this.#key, { ...this.#options, signal: this.#stop.signal });
		const id = await this.#id;
		const { parallel = 4 } = this.#options;
		while (this.#running.size >= Math.max(1, parallel)) await Promise.race(this.#running);
		if (this.#error) throw this.#error;
		const bytes = this.#bytes.subarray(0, this.#length);
		const part = ++this.#parts;
		this.#bytes = new Uint8Array(64 * 1024);
		this.#length = 0;
		this.#partSize = Math.max(1, this.#sizeAfter(part));
		const run = this.#client
			.putPart(this.#key, id, part, bytes, { signal: this.#stop.signal })
			.then(
				(etag) => {
					this.#etags[part - 1] = etag;
				},
				(error) => {
					this.#error ??= error;
				},
			)
			.finally(() => this.#running.delete(run));
		this.#running.add(run);
	}

	#sizeAfter(part: number): number {
		const { partSize = 16 * MiB, exactPartSize, growsAfter = 500, growsBy = 2, mostPartSize = 5 * 2 ** 30 } = this.#options;
		if (exactPartSize) return exactPartSize;
		const size = part === 1 ? partSize : this.#partSize;
		return part % growsAfter === 0 ? Math.min(size * growsBy, mostPartSize) : size;
	}

	/** Sends the rest. The object is there when it is done. */
	async finish(): Promise<void> {
		if (this.#hasEnded) return;
		this.#hasEnded = true;
		const options = { ...this.#options, signal: this.#stop.signal };
		try {
			if (this.#error) throw this.#error;
			if (!this.#id && this.#length <= this.#mostAtOnce) {
				await this.#client.put(this.#key, this.#bytes.subarray(0, this.#length), options);
			} else {
				if (this.#length > 0) await this.#sendPart();
				await Promise.all(this.#running);
				if (this.#error) throw this.#error;
				await this.#client.finishParts(this.#key, await this.#id!, this.#etags, options);
			}
			this.#bytes = new Uint8Array();
		} catch (error) {
			await this.#drop();
			throw error;
		}
	}

	/** Gives up. Nothing is left on the server. */
	async abort(): Promise<void> {
		if (this.#hasEnded) return;
		this.#hasEnded = true;
		await this.#drop();
	}

	async #drop(): Promise<void> {
		this.#stop.abort(new Error("The upload was given up"));
		await Promise.all(this.#running);
		this.#bytes = new Uint8Array();
		const id = await this.#id?.catch(() => undefined);
		if (id !== undefined) await this.#client.dropParts(this.#key, id).catch(() => {});
	}
}
