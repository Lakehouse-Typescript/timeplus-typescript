import { DbError } from "../../../common/errors.ts";
import type { Files } from "../../files.ts";
import { type ListedObject, type ObjectFacts, type ObjectStorage, type ObjectWriter, randomLetters, type StoredObject } from "./storage.ts";

/** Keeps objects as files in a folder of this machine, whose names are the keys. */
export class LocalStorage implements ObjectStorage {
	readonly kind = "Local";
	readonly bucket = "";
	readonly prefix: string;
	readonly #files: Files;

	/** `prefix` is the whole path of the folder of `files`, with a slash at the end. */
	constructor(files: Files, prefix: string) {
		this.#files = files;
		this.prefix = prefix;
	}

	#path(key: string): string {
		return key.slice(this.prefix.length);
	}

	read({ key }: Pick<StoredObject, "key">, start: number, end: number): Uint8Array {
		const file = this.#files.open(this.#path(key), "read");
		try {
			return file.read(start, end - start);
		} finally {
			file.close();
		}
	}

	write(key: string, bytes: Uint8Array): void {
		this.#files.write(this.#path(key), bytes);
	}

	create(key: string): ObjectWriter {
		const file = this.#files.open(this.#path(key), "write");
		return {
			write: (bytes) => file.append(bytes),
			finish: () => file.close(),
			abort: () => {
				file.close();
				this.remove([key]);
			},
		};
	}

	copy(from: string, to: string): void {
		this.#files.write(this.#path(to), this.#files.read(this.#path(from)));
	}

	remove(keys: readonly string[]): void {
		for (const key of keys) this.#files.remove(this.#path(key));
	}

	async list(prefix: string): Promise<ListedObject[]> {
		const found: ListedObject[] = [];
		const look = (folder: string): void => {
			for (const name of this.#files.list(folder)) {
				const path = folder === "" ? name : `${folder}/${name}`;
				if (this.#files.isFolder(path)) look(path);
				else found.push({ key: this.prefix + path, size: this.#files.size(path), modified: this.#files.modified(path) });
			}
		};
		look(this.#path(prefix).replace(/\/$/, ""));
		return found;
	}

	async has(prefix: string): Promise<boolean> {
		const path = this.#path(prefix);
		const at = path.lastIndexOf("/");
		return this.#files.list(path.slice(0, Math.max(at, 0))).some((name) => name.startsWith(path.slice(at + 1)));
	}

	async about(key: string): Promise<ObjectFacts | undefined> {
		return this.#files.exists(this.#path(key)) ? { size: this.#files.size(this.#path(key)) } : undefined;
	}

	ofBucket(): never {
		throw new DbError("NOT_IMPLEMENTED", "cloneObjectStorage() is not implemented for LocalObjectStorage");
	}

	newKey(): string {
		return this.prefix + randomLetters(32);
	}
}
