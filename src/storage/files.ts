import { DbError } from "../common/errors.ts";

/** A file that stays open for reading and writing at any place. */
export interface OpenFile {
	readonly path: string;
	size(): number;
	/** Reads up to `length` bytes at `offset`; fewer at the end of the file. */
	read(offset: number, length: number): Uint8Array;
	append(bytes: Uint8Array): void;
	write(offset: number, bytes: Uint8Array): void;
	truncate(size: number): void;
	/** Makes sure that what was written survives a crash of the machine. */
	sync(): void;
	close(): void;
}

/** Where data is kept. Paths are relative to the data folder and use `/`. Folders of new files are made as needed. */
export interface Files {
	/** The folder on disk, or undefined if data is only in memory. */
	readonly root: string | undefined;
	exists(path: string): boolean;
	isFolder(path: string): boolean;
	size(path: string): number;
	/** Milliseconds since 1970. */
	modified(path: string): number;
	read(path: string): Uint8Array;
	/** Writes a whole file; a reader sees the old or the new one and nothing in between. */
	write(path: string, bytes: Uint8Array, options?: { sync?: boolean }): void;
	open(path: string, mode: "read" | "write"): OpenFile;
	/** Names of files and folders in a folder, sorted; empty if there is no such folder. */
	list(path: string): string[];
	makeFolder(path: string): void;
	/** Moves a file or a folder. */
	rename(from: string, to: string): void;
	/** A second name for the same file, or a copy where that cannot be had. */
	link(from: string, to: string): void;
	/** Removes a file, or a folder with all that is in it. Nothing happens if it is not there. */
	remove(path: string): void;
	/** Bytes that can still be written. */
	free(): number;
	/** Bytes in all. */
	capacity(): number;
}

class MemoryFile implements OpenFile {
	readonly path: string;
	bytes: Uint8Array;
	length: number;
	modified = Date.now();

	constructor(path: string, bytes: Uint8Array) {
		this.path = path;
		this.bytes = bytes;
		this.length = bytes.length;
	}

	size(): number {
		return this.length;
	}

	read(offset: number, length: number): Uint8Array {
		return this.bytes.subarray(offset, Math.min(this.length, offset + length));
	}

	append(bytes: Uint8Array): void {
		this.write(this.length, bytes);
	}

	write(offset: number, bytes: Uint8Array): void {
		const end = offset + bytes.length;
		if (end > this.bytes.length) {
			// A new array, so that what was read before does not change.
			const grown = new Uint8Array(Math.max(end, this.bytes.length * 2, 4096));
			grown.set(this.bytes.subarray(0, this.length));
			this.bytes = grown;
		}
		this.bytes.set(bytes, offset);
		this.length = Math.max(this.length, end);
		this.modified = Date.now();
	}

	truncate(size: number): void {
		this.length = Math.min(this.length, size);
		this.modified = Date.now();
	}

	sync(): void {}
	close(): void {}
}

/** Files that are gone when the program ends. */
export class MemoryFiles implements Files {
	readonly root = undefined;
	readonly #files = new Map<string, MemoryFile>();
	readonly #folders = new Set<string>([""]);

	#clean(path: string): string {
		return path
			.split("/")
			.filter((part) => part !== "" && part !== ".")
			.join("/");
	}

	#file(path: string): MemoryFile {
		const file = this.#files.get(this.#clean(path));
		if (!file) throw new DbError("FILE_DOESNT_EXIST", `File ${path} doesn't exist`);
		return file;
	}

	exists(path: string): boolean {
		const clean = this.#clean(path);
		return this.#files.has(clean) || this.#folders.has(clean);
	}

	isFolder(path: string): boolean {
		return this.#folders.has(this.#clean(path));
	}

	size(path: string): number {
		return this.#file(path).length;
	}

	modified(path: string): number {
		if (!this.isFolder(path)) return this.#file(path).modified;
		return Math.max(0, ...this.list(path).map((name) => this.modified(`${path}/${name}`)));
	}

	read(path: string): Uint8Array {
		const file = this.#file(path);
		return file.bytes.subarray(0, file.length);
	}

	write(path: string, bytes: Uint8Array): void {
		const clean = this.#clean(path);
		this.#makeParents(clean);
		this.#files.set(clean, new MemoryFile(clean, bytes.slice()));
	}

	#makeParents(path: string): void {
		for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) this.#folders.add(path.slice(0, end));
	}

	open(path: string, mode: "read" | "write"): OpenFile {
		const clean = this.#clean(path);
		let file = this.#files.get(clean);
		if (!file) {
			if (mode === "read") return this.#file(path);
			file = new MemoryFile(clean, new Uint8Array(0));
			this.#makeParents(clean);
			this.#files.set(clean, file);
		}
		return file;
	}

	list(path: string): string[] {
		const clean = this.#clean(path);
		const prefix = clean === "" ? "" : `${clean}/`;
		const names = new Set<string>();
		for (const known of [this.#files.keys(), this.#folders.keys()]) {
			for (const name of known) {
				if (name !== "" && name.startsWith(prefix) && name.length > prefix.length) names.add(name.slice(prefix.length).split("/")[0]!);
			}
		}
		return [...names].sort();
	}

	makeFolder(path: string): void {
		const clean = this.#clean(path);
		this.#makeParents(clean);
		this.#folders.add(clean);
	}

	rename(from: string, to: string): void {
		const source = this.#clean(from);
		const target = this.#clean(to);
		if (!this.exists(source)) throw new DbError("FILE_DOESNT_EXIST", `File ${from} doesn't exist`);
		this.#makeParents(target);
		const file = this.#files.get(source);
		if (file) {
			this.#files.delete(source);
			this.#files.set(target, file);
			return;
		}
		for (const [name, inner] of [...this.#files]) {
			if (!name.startsWith(`${source}/`)) continue;
			this.#files.delete(name);
			this.#files.set(target + name.slice(source.length), inner);
		}
		for (const name of [...this.#folders]) {
			if (name !== source && !name.startsWith(`${source}/`)) continue;
			this.#folders.delete(name);
			this.#folders.add(target + name.slice(source.length));
		}
	}

	link(from: string, to: string): void {
		const target = this.#clean(to);
		this.#makeParents(target);
		this.#files.set(target, this.#file(from));
	}

	remove(path: string): void {
		const clean = this.#clean(path);
		if (this.#files.delete(clean)) return;
		for (const name of [...this.#files.keys()]) if (name.startsWith(`${clean}/`)) this.#files.delete(name);
		for (const name of [...this.#folders]) if (name === clean || name.startsWith(`${clean}/`)) this.#folders.delete(name);
		this.#folders.add("");
	}

	free(): number {
		return 2 ** 40;
	}

	capacity(): number {
		return 2 ** 40;
	}
}
