import { DbError } from "../../../common/errors.ts";
import { NotReady } from "../../../functions/not-ready.ts";
import type { OpenFile } from "../../files.ts";
import type { Attributes, ObjectStorage, ObjectWriter, StoredObject } from "./storage.ts";

const KiB = 1024;
const MiB = 1024 * KiB;
/** A request takes so long that it is not worth to ask for less. */
const leastFetched = 64 * KiB;
const mostAhead = 8 * MiB;
/** So many bytes may wait to be sent before whoever writes them has to wait too. */
const mostWaiting = 64 * MiB;
/** So many requests are made at the same time. */
const parallel = 16;

interface Chunk {
	readonly start: number;
	readonly end: number;
	readonly ready: Promise<void>;
	bytes?: Uint8Array;
	error?: unknown;
	/** Whoever wanted it has got it, so it can go. */
	isDone: boolean;
}

interface Work {
	readonly path: string;
	readonly done: Promise<void>;
}

const nothing = new Uint8Array(0);

const readOnly = (): never => {
	throw new DbError("NOT_IMPLEMENTED", "A file that is open for reading cannot be changed");
};

/** A file whose bytes are here. */
class BytesFile implements OpenFile {
	readonly path: string;
	readonly #bytes: Uint8Array;

	constructor(path: string, bytes: Uint8Array) {
		this.path = path;
		this.#bytes = bytes;
	}

	size(): number {
		return this.#bytes.length;
	}

	read(offset: number, length: number): Uint8Array {
		return this.#bytes.subarray(offset, offset + length);
	}

	append = readOnly;
	write = readOnly;
	truncate = readOnly;
	sync(): void {}
	close(): void {}
}

/** Reads an object that is far away. What is not there yet is fetched, and whoever wants it has to come again: see {@link NotReady}. */
class RemoteFile implements OpenFile {
	readonly path: string;
	readonly #size: number;
	readonly #fetch: (start: number, end: number) => Uint8Array | Promise<Uint8Array>;
	#chunks: Chunk[] = [];
	/** Where the last read ended. */
	#next = 0;
	/** Bytes that are fetched before somebody asks, more and more as long as the file is read from front to back. */
	#ahead = 0;
	/** The last answer came at once, so there is no use in asking for more than is wanted. */
	#isNear = false;

	constructor(path: string, size: number, fetch: (start: number, end: number) => Uint8Array | Promise<Uint8Array>) {
		this.path = path;
		this.#size = size;
		this.#fetch = fetch;
	}

	size(): number {
		return this.#size;
	}

	#ask(start: number, wanted: number): Chunk | Uint8Array {
		const later = this.#chunks.filter((chunk) => chunk.start > start).map((chunk) => chunk.start);
		const enough = this.#isNear ? wanted : Math.max(wanted + this.#ahead, start + leastFetched);
		const end = Math.min(enough, this.#size, ...later);
		const bytes = this.#fetch(start, end);
		this.#isNear = !(bytes instanceof Promise);
		if (!(bytes instanceof Promise)) return bytes;
		const ready = bytes.then(
			(found) => {
				if (found.length === end - start) chunk.bytes = found;
				else chunk.error = new DbError("CANNOT_READ_ALL_DATA", `Cannot read all data of ${this.path}: got ${found.length} bytes`);
			},
			(error) => {
				chunk.error = error;
			},
		);
		const chunk: Chunk = { start, end, ready, isDone: false };
		this.#chunks.push(chunk);
		return chunk;
	}

	/** The bytes at a place that are there, or else fetches them and more. */
	#at(offset: number, wanted: number): Uint8Array {
		const chunk = this.#chunks.find(({ start, end }) => start <= offset && offset < end);
		if (chunk?.error) {
			this.#chunks = this.#chunks.filter((other) => other !== chunk);
			throw chunk.error;
		}
		if (chunk?.bytes) {
			chunk.isDone = false;
			return chunk.bytes.subarray(offset - chunk.start);
		}
		let missing = chunk;
		if (!missing) {
			this.#chunks = this.#chunks.filter(({ isDone }) => !isDone);
			const found = this.#ask(offset, wanted);
			if (found instanceof Uint8Array) return found;
			missing = found;
		}
		throw new NotReady(this.path, missing.ready, () => {
			for (const one of this.#chunks) one.isDone = true;
		});
	}

	read(offset: number, length: number): Uint8Array {
		const end = Math.min(this.#size, offset + length);
		if (end <= offset) return nothing;
		if (offset !== this.#next) this.#ahead = 0;
		const first = this.#at(offset, end);
		if (first.length >= end - offset) {
			this.#goOn(offset, end);
			return first.subarray(0, end - offset);
		}
		const all = new Uint8Array(end - offset);
		let filled = 0;
		for (let piece = first; ; piece = this.#at(offset + filled, end)) {
			all.set(piece.subarray(0, all.length - filled), filled);
			filled += Math.min(piece.length, all.length - filled);
			if (filled === all.length) break;
		}
		this.#goOn(offset, end);
		return all;
	}

	/** Fetches what comes next if it looks as if that will be wanted. */
	#goOn(offset: number, end: number): void {
		if (offset === this.#next && offset > 0) this.#ahead = Math.min(mostAhead, Math.max(end - offset, leastFetched, 2 * this.#ahead));
		this.#next = end;
		if (this.#ahead === 0 || this.#chunks.length === 0) return;
		const known = Math.max(...this.#chunks.map((chunk) => chunk.end));
		if (known < this.#size && known >= end && known - end < this.#ahead / 2) this.#ask(known, known);
	}

	append = readOnly;
	write = readOnly;
	truncate = readOnly;
	sync(): void {}

	close(): void {
		this.#chunks = [];
	}
}

/** Several objects as one file. */
class JoinedFile implements OpenFile {
	readonly path: string;
	readonly #parts: readonly { readonly file: OpenFile; readonly start: number; readonly end: number }[];

	constructor(path: string, files: readonly OpenFile[]) {
		this.path = path;
		let start = 0;
		this.#parts = files.map((file) => ({ file, start, end: (start += file.size()) }));
	}

	size(): number {
		return this.#parts.at(-1)?.end ?? 0;
	}

	read(offset: number, length: number): Uint8Array {
		const stop = Math.min(this.size(), offset + length);
		if (stop <= offset) return nothing;
		const pieces = this.#parts
			.filter(({ start, end }) => start < stop && end > offset)
			.map(({ file, start }) => file.read(Math.max(0, offset - start), stop - Math.max(start, offset)));
		if (pieces.length === 1) return pieces[0]!;
		const all = new Uint8Array(stop - offset);
		let at = 0;
		for (const piece of pieces) {
			all.set(piece, at);
			at += piece.length;
		}
		return all;
	}

	append = readOnly;
	write = readOnly;
	truncate = readOnly;
	sync(): void {}

	close(): void {
		for (const { file } of this.#parts) file.close();
	}
}

/** Writes an object in the order in which its bytes come. Those that come while others are sent wait in memory. */
class QueuedWriter {
	readonly #writer: ObjectWriter;
	readonly #count: (bytes: number) => void;
	#last: Promise<void> | undefined;
	size = 0;

	constructor(writer: ObjectWriter, count: (bytes: number) => void) {
		this.#writer = writer;
		this.#count = count;
	}

	append(bytes: Uint8Array): void {
		if (bytes.length === 0) return;
		this.size += bytes.length;
		if (!this.#last) {
			const work = this.#writer.write(bytes);
			if (work) this.#last = this.#counted(work, bytes.length);
			return;
		}
		// Whoever wrote them may use the array again.
		const copy = bytes.slice();
		this.#last = this.#counted(
			this.#last.then(() => this.#writer.write(copy)),
			copy.length,
		);
	}

	#counted(work: Promise<void>, bytes: number): Promise<void> {
		this.#count(bytes);
		const done = work.finally(() => this.#count(-bytes));
		done.catch(() => {});
		return done;
	}

	finish(): void | Promise<void> {
		return this.#last ? this.#last.then(() => this.#writer.finish()) : this.#writer.finish();
	}

	abort(): void {
		Promise.resolve(this.#last)
			.catch(() => {})
			.then(() => this.#writer.abort())
			.catch(() => {});
	}
}

export interface ObjectsOptions {
	readonly storage: ObjectStorage;
	/** Told of work that has failed and that nobody waits for. */
	readonly onError: (error: unknown) => void;
}

/**
 * What files on a disk consist of. Objects are written in the background, see {@link settle}. Small ones stay in memory, so that they can be
 * read at once: those that say what a part has, but not its values.
 */
export class Objects {
	readonly storage: ObjectStorage;
	readonly #onError: (error: unknown) => void;
	readonly #kept = new Map<string, Uint8Array>();
	/** What could not be fetched, until somebody asks for it again. */
	readonly #failed = new Map<string, unknown>();
	/** The last thing that is done with a key. */
	readonly #busy = new Map<string, Promise<void>>();
	readonly #works = new Set<Work>();
	readonly #errors: { readonly path: string; readonly error: unknown }[] = [];
	#waiting = 0;

	constructor({ storage, onError }: ObjectsOptions) {
		this.storage = storage;
		this.#onError = onError;
	}

	/** Whether a file is one that stays in memory. */
	static isSmall(path: string): boolean {
		const name = path.slice(path.lastIndexOf("/") + 1);
		return name.endsWith(".bin") ? /^wal(_\d+)*\.bin$/.test(name) : !/^skp_idx_.*\.idx2?$/.test(name);
	}

	/** Reads an object once nobody writes it any more. */
	#fetch(object: StoredObject, start = 0, end = object.size): Uint8Array | Promise<Uint8Array> {
		const busy = this.#busy.get(object.key);
		return busy ? busy.then(() => this.storage.read(object, start, end)) : this.storage.read(object, start, end);
	}

	#readObject(path: string, object: StoredObject, isSmall: boolean): Uint8Array {
		const { key, size } = object;
		const known = this.#kept.get(key);
		if (known) return known;
		if (size === 0) return nothing;
		if (this.#failed.has(key)) {
			const error = this.#failed.get(key);
			this.#failed.delete(key);
			throw error;
		}
		const bytes = this.#fetch(object);
		if (!(bytes instanceof Promise)) return bytes;
		const ready = bytes.then(
			(found) => this.#kept.set(key, found),
			(error) => this.#failed.set(key, error),
		);
		throw new NotReady(path, ready, isSmall ? undefined : () => this.#kept.delete(key));
	}

	/** All that is in a file. */
	read(path: string, objects: readonly StoredObject[]): Uint8Array {
		const isSmall = Objects.isSmall(path);
		if (objects.length === 1) return this.#readObject(path, objects[0]!, isSmall);
		const pieces = objects.map((object) => this.#readObject(path, object, isSmall));
		const all = new Uint8Array(pieces.reduce((size, piece) => size + piece.length, 0));
		let at = 0;
		for (const piece of pieces) {
			all.set(piece, at);
			at += piece.length;
		}
		return all;
	}

	open(path: string, objects: readonly StoredObject[]): OpenFile {
		const files = objects.map((object) => {
			const known = this.#kept.get(object.key);
			return known ? new BytesFile(path, known) : new RemoteFile(path, object.size, (start, end) => this.#fetch(object, start, end));
		});
		return files.length === 1 ? files[0]! : new JoinedFile(path, files);
	}

	/** Fetches objects that are to stay in memory. */
	async keep(objects: Iterable<StoredObject>): Promise<void> {
		const wanted = [...objects].filter(({ key }) => !this.#kept.has(key)).reverse();
		const fetch = async (): Promise<void> => {
			for (let next = wanted.pop(); next; next = wanted.pop()) {
				this.#kept.set(next.key, next.size === 0 ? nothing : await this.#fetch(next));
			}
		};
		await Promise.all(Array.from({ length: Math.min(parallel, wanted.length) }, fetch));
	}

	/** Does something with a key after what was started before. */
	#start(path: string, key: string, run: () => void | Promise<void>): void {
		const before = this.#busy.get(key);
		const result = before ? before.catch(() => {}).then(run) : run();
		if (!result) return;
		const work: Work = {
			path,
			done: result
				.catch((error) => {
					this.#errors.push({ path, error });
				})
				.finally(() => {
					this.#works.delete(work);
					if (this.#busy.get(key) === result) this.#busy.delete(key);
				}),
		};
		this.#busy.set(key, result);
		this.#works.add(work);
	}

	write(path: string, key: string, bytes: Uint8Array, attributes?: Attributes): void {
		const own = bytes.slice();
		if (Objects.isSmall(path)) this.#kept.set(key, own);
		this.#start(path, key, () => this.storage.write(key, own, attributes));
	}

	/** Writes an object that only matters for its key and its attributes. */
	note(path: string, key: string, attributes: Attributes): void {
		this.#start(path, key, () => this.storage.write(key, new Uint8Array([48]), attributes));
	}

	/** Starts an object that is written piece by piece. `finish` gives its size. */
	create(path: string, key: string, attributes?: Attributes): { append(bytes: Uint8Array): void; finish(): number; abort(): void } {
		const pieces: Uint8Array[] | undefined = Objects.isSmall(path) ? [] : undefined;
		const writer = new QueuedWriter(this.storage.create(key, attributes), (bytes) => {
			this.#waiting += bytes;
		});
		return {
			append: (bytes) => {
				pieces?.push(bytes.slice());
				writer.append(bytes);
			},
			finish: () => {
				if (pieces) this.#kept.set(key, pieces.length === 1 ? pieces[0]! : concat(pieces, writer.size));
				this.#start(path, key, () => writer.finish());
				return writer.size;
			},
			abort: () => writer.abort(),
		};
	}

	copy(path: string, from: string, to: string): void {
		const known = this.#kept.get(from);
		if (known) this.#kept.set(to, known);
		const before = this.#busy.get(from);
		this.#start(path, to, () => (before ? before.then(() => this.storage.copy(from, to)) : this.storage.copy(from, to)));
	}

	/** Removes objects. If that fails, they stay where nobody finds them, and only the log tells of it. */
	remove(keys: readonly string[]): void {
		if (keys.length === 0) return;
		for (const key of keys) this.#kept.delete(key);
		const before = keys.flatMap((key) => this.#busy.get(key)?.catch(() => {}) ?? []);
		const remove = (): void | Promise<void> => this.storage.remove(keys);
		const result = before.length > 0 ? Promise.all(before).then(remove) : remove();
		if (!result) return;
		const work: Work = { path: "", done: result.catch(this.#onError).finally(() => this.#works.delete(work)) };
		this.#works.add(work);
	}

	/** Waits while so much is still to be sent that it would fill the memory. */
	async room(): Promise<void> {
		while (this.#waiting > mostWaiting) await new Promise((wake) => setTimeout(wake, 10));
	}

	/** Waits until what was written in a folder is safe. Throws what went wrong there. */
	async settle(folder: string): Promise<void> {
		const isInside = (path: string): boolean => folder === "" || path === folder || path.startsWith(`${folder}/`);
		for (;;) {
			const works = [...this.#works].filter(({ path }) => isInside(path));
			if (works.length === 0) break;
			await Promise.all(works.map(({ done }) => done));
		}
		const found = this.#errors.filter(({ path }) => isInside(path));
		if (found.length === 0) return;
		for (const failure of found) this.#errors.splice(this.#errors.indexOf(failure), 1);
		throw found[0]!.error;
	}
}

function concat(pieces: readonly Uint8Array[], size: number): Uint8Array {
	const all = new Uint8Array(size);
	let at = 0;
	for (const piece of pieces) {
		all.set(piece, at);
		at += piece.length;
	}
	return all;
}
