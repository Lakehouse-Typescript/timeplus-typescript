import { stringToBytes } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import { sipHash128 } from "../../../common/hash/sip.ts";
import type { Files } from "../../files.ts";
import type { PlaceConfig } from "../config.ts";
import type { Attributes, CopyOptions, ListedObject, ObjectFacts, ObjectStorage, ObjectWriter, StoredObject } from "./storage.ts";

/** Keeps copies of what was read from far away on this machine, in the same files as Proton does. */

const MiB = 2 ** 20;

export interface CacheSettings {
	/** The folder as the configuration has it. */
	readonly path: string;
	readonly maxSize: number;
	readonly maxElements: number;
	readonly maxSegmentSize: number;
	/** Pieces begin and end at multiples of this. */
	readonly alignment: number;
	readonly keepsWritten: boolean;
	/** So often a piece has to be asked for before it is kept. */
	readonly hitsThreshold: number;
	/** Larger pieces are not kept, if this is not 0. */
	readonly bypassThreshold: number;
}

const powers: Readonly<Record<string, number>> = { k: 1, K: 1, M: 2, G: 3, T: 4 };

/** Reads numbers such as `5`, `5M` and `5Mi`. */
function readSize(text: string): number {
	const [, digits, letter, isBinary] = /^(\d+)(?:([kKMGT])(i?))?$/.exec(text) ?? [];
	if (digits === undefined) throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot parse input: ${text} is not a size`);
	return Number(digits) * (letter ? (isBinary ? 1024 : 1000) ** powers[letter]! : 1);
}

export function readCacheSettings(config: PlaceConfig): CacheSettings {
	const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);
	const size = (name: string, otherwise: number): number => (config.has(name) ? readSize(config.string(name)) : otherwise);
	if (!config.has("path")) throw wrong("Expected cache path (`path`) in configuration");
	if (!config.has("max_size")) throw wrong("Expected cache size (`size`) in configuration");
	const maxSize = size("max_size", 0);
	if (maxSize === 0) throw wrong("Expected non-zero size for cache configuration");
	const path = config.string("path");
	if (path === "") throw wrong("Disk Cache requires non-empty `path` field (cache base path) in config");
	return {
		path,
		maxSize,
		maxElements: config.size("max_elements", MiB),
		maxSegmentSize: size("max_file_segment_size", 8 * MiB),
		alignment: Math.max(1, config.size("boundary_alignment", MiB)),
		keepsWritten: config.size("cache_on_write_operations") !== 0,
		hitsThreshold: config.size("cache_hits_threshold"),
		bypassThreshold: config.size("enable_bypass_cache_with_threashold") !== 0 ? size("bypass_cache_threashold", 256 * MiB) : 0,
	};
}

/** A piece of an object that is kept. */
export interface Segment {
	/** The hash of the key of the object. */
	readonly key: string;
	readonly offset: number;
	readonly size: number;
	hits: number;
}

export class FileCache {
	readonly name: string;
	readonly settings: CacheSettings;
	readonly #files: Files;
	/** Those that were used last come last. */
	readonly #segments = new Set<Segment>();
	readonly #byKey = new Map<string, Segment[]>();
	/** How often pieces were asked for that are not kept yet. */
	readonly #asked = new Map<string, number>();
	#size = 0;

	constructor(name: string, settings: CacheSettings, files: Files) {
		this.name = name;
		this.settings = settings;
		this.#files = files;
		this.#load();
	}

	static keyOf(objectKey: string): string {
		return BigInt.asUintN(128, sipHash128(stringToBytes(objectKey)))
			.toString(16)
			.padStart(32, "0");
	}

	get segments(): Iterable<Segment> {
		return this.#segments;
	}

	get count(): number {
		return this.#segments.size;
	}

	get size(): number {
		return this.#size;
	}

	/** Where a piece is, as `system.filesystem_cache` shows it. */
	pathOf(segment: Segment): string {
		return `${this.settings.path.replace(/\/*$/, "/")}${this.#file(segment)}`;
	}

	segmentsOf(objectKey: string): readonly Segment[] {
		return this.#byKey.get(FileCache.keyOf(objectKey)) ?? [];
	}

	#file({ key, offset }: Pick<Segment, "key" | "offset">): string {
		return `${key.slice(0, 3)}/${key}/${offset}`;
	}

	#load(): void {
		for (const start of this.#files.list("")) {
			if (!/^[0-9a-f]{3}$/.test(start)) continue;
			for (const key of this.#files.list(start)) {
				for (const name of this.#files.list(`${start}/${key}`)) {
					const path = `${start}/${key}/${name}`;
					if (/^\d+$/.test(name)) this.#add({ key, offset: Number(name), size: this.#files.size(path), hits: 0 });
					else this.#files.remove(path);
				}
			}
		}
		this.#makeRoom(0);
	}

	#add(segment: Segment): void {
		this.#segments.add(segment);
		this.#size += segment.size;
		const others = this.#byKey.get(segment.key);
		if (!others) this.#byKey.set(segment.key, [segment]);
		else {
			others.push(segment);
			others.sort((a, b) => a.offset - b.offset);
		}
	}

	#drop(segment: Segment): void {
		if (!this.#segments.delete(segment)) return;
		this.#size -= segment.size;
		const others = this.#byKey.get(segment.key)!;
		others.splice(others.indexOf(segment), 1);
		if (others.length > 0) {
			this.#files.remove(this.#file(segment));
			return;
		}
		this.#byKey.delete(segment.key);
		this.#files.remove(`${segment.key.slice(0, 3)}/${segment.key}`);
	}

	/** Takes out what was not used for the longest time. Returns false if there cannot be enough room. */
	#makeRoom(bytes: number): boolean {
		const { maxSize, maxElements } = this.settings;
		if (bytes > maxSize) return false;
		const more = bytes > 0 ? 1 : 0;
		for (const segment of this.#segments) {
			if (this.#size + bytes <= maxSize && this.#segments.size + more <= maxElements) break;
			this.#drop(segment);
		}
		return true;
	}

	find(key: string, at: number): Segment | undefined {
		return this.#byKey.get(key)?.find(({ offset, size }) => offset <= at && at < offset + size);
	}

	/** Where the next piece after a place starts. */
	nextAfter(key: string, at: number): number {
		return this.#byKey.get(key)?.find(({ offset }) => offset > at)?.offset ?? Number.POSITIVE_INFINITY;
	}

	/** Reads a part of a piece. Gives nothing if somebody has removed its file. */
	read(segment: Segment, start: number, end: number): Uint8Array | undefined {
		segment.hits++;
		this.#segments.delete(segment);
		this.#segments.add(segment);
		try {
			const file = this.#files.open(this.#file(segment), "read");
			try {
				const bytes = file.read(start - segment.offset, end - start);
				if (bytes.length === end - start) return bytes;
			} finally {
				file.close();
			}
		} catch {}
		this.#drop(segment);
		return undefined;
	}

	/** Keeps a piece, if it is asked for often enough. */
	put(key: string, offset: number, bytes: Uint8Array): void {
		const { hitsThreshold } = this.settings;
		if (bytes.length === 0 || this.find(key, offset)) return;
		if (hitsThreshold > 0) {
			const place = `${key}/${offset}`;
			const asked = (this.#asked.get(place) ?? 0) + 1;
			this.#asked.set(place, asked);
			if (asked <= hitsThreshold) return;
			this.#asked.delete(place);
		}
		if (!this.#makeRoom(bytes.length)) return;
		const segment = { key, offset, size: bytes.length, hits: 0 };
		this.#files.write(this.#file(segment), bytes);
		this.#add(segment);
	}

	remove(objectKey: string): void {
		for (const segment of [...this.segmentsOf(objectKey)]) this.#drop(segment);
	}
}

/** Reads objects through a cache. */
export class CachedStorage implements ObjectStorage {
	readonly inner: ObjectStorage;
	readonly cache: FileCache;

	constructor(inner: ObjectStorage, cache: FileCache) {
		this.inner = inner;
		this.cache = cache;
	}

	get kind(): ObjectStorage["kind"] {
		return this.inner.kind;
	}

	get prefix(): string {
		return this.inner.prefix;
	}

	get bucket(): string {
		return this.inner.bucket;
	}

	/** Gives what is kept, or a promise if some of it has to be fetched. */
	read(object: StoredObject, start: number, end: number): Uint8Array | Promise<Uint8Array> {
		const { bypassThreshold } = this.cache.settings;
		if (bypassThreshold > 0 && end - start >= bypassThreshold) return this.inner.read(object, start, end);
		const key = FileCache.keyOf(object.key);
		const result = new Uint8Array(end - start);
		let at = start;
		const goOn = (): Uint8Array | Promise<Uint8Array> => {
			while (at < end) {
				const segment = this.cache.find(key, at);
				const stop = segment && Math.min(end, segment.offset + segment.size);
				const known = segment && this.cache.read(segment, at, stop!);
				if (known) {
					result.set(known, at - start);
					at += known.length;
					continue;
				}
				const fetched = this.#fetch(key, object, at, end);
				if (fetched instanceof Promise) return fetched.then(take).then(goOn);
				take(fetched);
			}
			return result;
		};
		const take = ({ offset, bytes }: { offset: number; bytes: Uint8Array }): void => {
			const wanted = bytes.subarray(at - offset, end - offset);
			if (wanted.length === 0) throw new DbError("CANNOT_READ_ALL_DATA", `Cannot read all data of object ${object.key}`);
			result.set(wanted, at - start);
			at += wanted.length;
		};
		return goOn();
	}

	/** Fetches a whole piece around a place, and more if more is wanted. */
	#fetch(
		key: string,
		object: StoredObject,
		at: number,
		end: number,
	): { offset: number; bytes: Uint8Array } | Promise<{ offset: number; bytes: Uint8Array }> {
		const { alignment, maxSegmentSize } = this.cache.settings;
		let offset = Math.floor(at / alignment) * alignment;
		for (let known = this.cache.find(key, offset); known; known = this.cache.find(key, offset)) offset = known.offset + known.size;
		const stop = Math.min(Math.ceil(end / alignment) * alignment, object.size, this.cache.nextAfter(key, at));
		const keep = (bytes: Uint8Array): { offset: number; bytes: Uint8Array } => {
			for (let from = 0; from < bytes.length; from += maxSegmentSize) {
				this.cache.put(key, offset + from, bytes.subarray(from, from + maxSegmentSize));
			}
			return { offset, bytes };
		};
		const bytes = this.inner.read(object, offset, stop);
		return bytes instanceof Promise ? bytes.then(keep) : keep(bytes);
	}

	write(key: string, bytes: Uint8Array, attributes?: Attributes): void | Promise<void> {
		this.cache.remove(key);
		const { keepsWritten, maxSegmentSize } = this.cache.settings;
		if (keepsWritten) {
			const hash = FileCache.keyOf(key);
			for (let at = 0; at < bytes.length; at += maxSegmentSize) this.cache.put(hash, at, bytes.subarray(at, at + maxSegmentSize));
		}
		return this.inner.write(key, bytes, attributes);
	}

	create(key: string, attributes?: Attributes): ObjectWriter {
		const writer = this.inner.create(key, attributes);
		if (!this.cache.settings.keepsWritten) return writer;
		const hash = FileCache.keyOf(key);
		let written = 0;
		return {
			write: (bytes) => {
				this.cache.put(hash, written, bytes);
				written += bytes.length;
				return writer.write(bytes);
			},
			finish: () => writer.finish(),
			abort: () => {
				this.cache.remove(key);
				return writer.abort();
			},
		};
	}

	copy(from: string, to: string, options?: CopyOptions): void | Promise<void> {
		this.cache.remove(to);
		return this.inner.copy(from, to, options);
	}

	remove(keys: readonly string[]): void | Promise<void> {
		for (const key of keys) this.cache.remove(key);
		return this.inner.remove(keys);
	}

	list(prefix: string): Promise<ListedObject[]> {
		return this.inner.list(prefix);
	}

	has(prefix: string): Promise<boolean> {
		return this.inner.has(prefix);
	}

	about(key: string): Promise<ObjectFacts | undefined> {
		return this.inner.about(key);
	}

	ofBucket(bucket: string): ObjectStorage {
		return this.inner.ofBucket(bucket);
	}

	newKey(): string {
		return this.inner.newKey();
	}
}
