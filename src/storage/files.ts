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
	/** Does what {@link sync} does with all that was written before, while others go on. Absent where that cannot be had. */
	syncLater?(): Promise<void>;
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
	/** Makes sure that the names in a folder survive a crash of the machine. Absent where there is nothing to do for that. */
	syncFolder?(path: string): void;
	/** Bytes that can still be written. */
	free(): number;
	/** Bytes in all. */
	capacity(): number;
	/**
	 * Fetches what has to be known of a folder before it can be used, where files are far away. Those with values are fetched when they are
	 * read, see `NotReady`, or now too if `all` is wanted.
	 */
	prepare?(path: string, all?: boolean): Promise<void>;
	/** Waits until all that was written in a folder is safe, where that goes on in the background. Throws what went wrong. */
	settle?(path: string): Promise<void>;
	/** Waits while too much is on its way to the files. */
	room?(): Promise<void>;
	/** Called once when the engine has ended. */
	close?(): void;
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

/** A folder in memory: what is in it by name. */
type Folder = Map<string, MemoryFile | Folder>;

const partsOf = (path: string): string[] => path.split("/").filter((part) => part !== "" && part !== ".");

/** Files that are gone when the program ends. */
export class MemoryFiles implements Files {
	readonly root = undefined;
	readonly #top: Folder = new Map();

	#find(path: string): MemoryFile | Folder | undefined {
		let found: MemoryFile | Folder | undefined = this.#top;
		for (const part of partsOf(path)) {
			if (!(found instanceof Map)) return undefined;
			found = found.get(part);
		}
		return found;
	}

	#file(path: string): MemoryFile {
		const file = this.#find(path);
		if (!(file instanceof MemoryFile)) throw new DbError("FILE_DOESNT_EXIST", `File ${path} doesn't exist`);
		return file;
	}

	/** The folder that something is in, which is made if it is not there, and the name in it. */
	#place(path: string): { folder: Folder; name: string } {
		const parts = partsOf(path);
		const name = parts.pop() ?? "";
		let folder = this.#top;
		for (const part of parts) {
			let next = folder.get(part);
			if (!(next instanceof Map)) {
				next = new Map();
				folder.set(part, next);
			}
			folder = next;
		}
		return { folder, name };
	}

	exists(path: string): boolean {
		return this.#find(path) !== undefined;
	}

	isFolder(path: string): boolean {
		return this.#find(path) instanceof Map;
	}

	size(path: string): number {
		return this.#file(path).length;
	}

	modified(path: string): number {
		const newest = (entry: MemoryFile | Folder): number => {
			if (entry instanceof MemoryFile) return entry.modified;
			let time = 0;
			for (const inner of entry.values()) time = Math.max(time, newest(inner));
			return time;
		};
		return newest(this.#find(path) ?? this.#file(path));
	}

	read(path: string): Uint8Array {
		const file = this.#file(path);
		return file.bytes.subarray(0, file.length);
	}

	write(path: string, bytes: Uint8Array): void {
		const { folder, name } = this.#place(path);
		folder.set(name, new MemoryFile(partsOf(path).join("/"), bytes.slice()));
	}

	open(path: string, mode: "read" | "write"): OpenFile {
		const known = this.#find(path);
		if (known instanceof MemoryFile || mode === "read") return this.#file(path);
		const { folder, name } = this.#place(path);
		const file = new MemoryFile(partsOf(path).join("/"), new Uint8Array(0));
		folder.set(name, file);
		return file;
	}

	list(path: string): string[] {
		const folder = this.#find(path);
		return folder instanceof Map ? [...folder.keys()].sort() : [];
	}

	makeFolder(path: string): void {
		if (partsOf(path).length === 0) return;
		const { folder, name } = this.#place(path);
		if (!(folder.get(name) instanceof Map)) folder.set(name, new Map());
	}

	rename(from: string, to: string): void {
		const moved = this.#find(from);
		if (!moved) throw new DbError("FILE_DOESNT_EXIST", `File ${from} doesn't exist`);
		const source = this.#place(from);
		source.folder.delete(source.name);
		const target = this.#place(to);
		const there = target.folder.get(target.name);
		if (there instanceof Map && moved instanceof Map) for (const [name, inner] of moved) there.set(name, inner);
		else target.folder.set(target.name, moved);
	}

	link(from: string, to: string): void {
		const file = this.#file(from);
		const { folder, name } = this.#place(to);
		folder.set(name, file);
	}

	remove(path: string): void {
		if (!this.exists(path)) return;
		const { folder, name } = this.#place(path);
		if (name === "") throw new Error("The folder of all files is not removed");
		folder.delete(name);
	}

	free(): number {
		return 2 ** 40;
	}

	capacity(): number {
		return 2 ** 40;
	}
}
