import type { DiskKind } from "../disk.ts";

/** A place that has objects under keys and no folders, such as a bucket of S3. Work that takes time gives a promise. */

export interface StoredObject {
	readonly key: string;
	readonly size: number;
}

export interface ListedObject extends StoredObject {
	/** Milliseconds since 1970. */
	readonly modified: number;
}

/** An object that is written piece by piece. It is there once `finish` is done. */
export interface ObjectWriter {
	write(bytes: Uint8Array): void | Promise<void>;
	finish(): void | Promise<void>;
	abort(): void | Promise<void>;
}

/** Texts that an object has besides its bytes. */
export type Attributes = Readonly<Record<string, string>>;

export interface ObjectFacts {
	readonly size: number;
	/** Absent if the storage keeps none. */
	readonly attributes?: Attributes | undefined;
}

export interface CopyOptions {
	/** What the new object has instead of the attributes of the old one. */
	readonly attributes?: Attributes | undefined;
	/** Where the old object is, if not in the same place. It must be of the same kind. */
	readonly source?: ObjectStorage | undefined;
}

export interface ObjectStorage {
	readonly kind: NonNullable<DiskKind["storage"]>;
	/** Name of the bucket, or nothing if there is no such thing. */
	readonly bucket: string;
	/** What all keys of a disk start with; empty or with a slash at the end. */
	readonly prefix: string;
	/** Bytes `[start, end)` of an object. */
	read(object: StoredObject, start: number, end: number): Uint8Array | Promise<Uint8Array>;
	/** Writes a whole object. The bytes belong to the storage from then on. */
	write(key: string, bytes: Uint8Array, attributes?: Attributes): void | Promise<void>;
	create(key: string, attributes?: Attributes): ObjectWriter;
	copy(from: string, to: string, options?: CopyOptions): void | Promise<void>;
	/** Nothing happens for keys that are not there. */
	remove(keys: readonly string[]): void | Promise<void>;
	/** All objects whose keys start with a prefix. */
	list(prefix: string): Promise<ListedObject[]>;
	/** Whether there is an object whose key starts with a prefix. */
	has(prefix: string): Promise<boolean>;
	/** Gives nothing if there is no such object. */
	about(key: string): Promise<ObjectFacts | undefined>;
	/** The same storage with another bucket. */
	ofBucket(bucket: string): ObjectStorage;
	/** A key for a new object, for storages where the name of the file does not matter. */
	newKey(): string;
}

/** Random lower-case letters. */
export function randomLetters(count: number): string {
	let result = "";
	while (result.length < count) {
		for (const byte of crypto.getRandomValues(new Uint8Array(count))) {
			// 234 is a multiple of 26, so that all letters are as likely.
			if (byte < 234 && result.length < count) result += String.fromCharCode(97 + (byte % 26));
		}
	}
	return result;
}
