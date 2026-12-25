import {
	closeSync,
	existsSync,
	fdatasync,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statfsSync,
	statSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DbError } from "../common/errors.ts";
import type { Files, OpenFile } from "./files.ts";
import { lockFolder } from "./folder-lock.ts";

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/** Runs something with a file and says in words of the engine if the file is not there. */
function withFile<Result>(path: string, run: () => Result): Result {
	try {
		return run();
	} catch (error) {
		if (isMissing(error)) throw new DbError("FILE_DOESNT_EXIST", `File ${path} doesn't exist`);
		throw error;
	}
}

function writeAll(descriptor: number, bytes: Uint8Array, position: number | null): void {
	for (let done = 0; done < bytes.length; ) {
		done += writeSync(descriptor, bytes, done, bytes.length - done, position === null ? null : position + done);
	}
}

class DiskFile implements OpenFile {
	readonly path: string;
	readonly #descriptor: number;
	#size: number;
	#closed = false;

	constructor(path: string, descriptor: number) {
		this.path = path;
		this.#descriptor = descriptor;
		this.#size = fstatSync(descriptor).size;
	}

	size(): number {
		return this.#size;
	}

	read(offset: number, length: number): Uint8Array {
		const bytes = new Uint8Array(Math.max(0, Math.min(length, this.#size - offset)));
		let done = 0;
		while (done < bytes.length) {
			const count = readSync(this.#descriptor, bytes, done, bytes.length - done, offset + done);
			if (count === 0) return bytes.subarray(0, done);
			done += count;
		}
		return bytes;
	}

	append(bytes: Uint8Array): void {
		this.write(this.#size, bytes);
	}

	write(offset: number, bytes: Uint8Array): void {
		writeAll(this.#descriptor, bytes, offset);
		this.#size = Math.max(this.#size, offset + bytes.length);
	}

	truncate(size: number): void {
		if (size >= this.#size) return;
		ftruncateSync(this.#descriptor, size);
		this.#size = size;
	}

	sync(): void {
		fsyncSync(this.#descriptor);
	}

	syncLater(): Promise<void> {
		return new Promise((resolve, reject) => fdatasync(this.#descriptor, (error) => (error ? reject(error) : resolve())));
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		closeSync(this.#descriptor);
	}
}

/** Files in a folder of the disk. */
export class DiskFiles implements Files {
	readonly root: string;
	#unlock: (() => void) | undefined;

	constructor(root: string) {
		this.root = root;
		mkdirSync(root, { recursive: true });
	}

	/** Files in a folder that nobody else can have until they are closed: no other process, and nothing else in this one. */
	static alone(root: string): DiskFiles {
		const files = new DiskFiles(root);
		files.#unlock = lockFolder(root);
		return files;
	}

	/** Lets others have the folder. */
	close(): void {
		this.#unlock?.();
		this.#unlock = undefined;
	}

	#full(path: string): string {
		return join(this.root, path);
	}

	#makeParent(full: string): void {
		mkdirSync(dirname(full), { recursive: true });
	}

	exists(path: string): boolean {
		return existsSync(this.#full(path));
	}

	isFolder(path: string): boolean {
		return statSync(this.#full(path), { throwIfNoEntry: false })?.isDirectory() ?? false;
	}

	size(path: string): number {
		return withFile(path, () => statSync(this.#full(path)).size);
	}

	modified(path: string): number {
		return withFile(path, () => statSync(this.#full(path)).mtimeMs);
	}

	read(path: string): Uint8Array {
		return withFile(path, () => new Uint8Array(readFileSync(this.#full(path))));
	}

	write(path: string, bytes: Uint8Array, options: { sync?: boolean } = {}): void {
		const full = this.#full(path);
		const temporary = `${full}.tmp`;
		const open = (): number => openSync(temporary, "w", 0o640);
		let descriptor: number;
		try {
			descriptor = open();
		} catch (error) {
			if (!isMissing(error)) throw error;
			this.#makeParent(full);
			descriptor = open();
		}
		try {
			writeAll(descriptor, bytes, null);
			if (options.sync) fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
		renameSync(temporary, full);
	}

	open(path: string, mode: "read" | "write"): OpenFile {
		const full = this.#full(path);
		if (mode === "read")
			return new DiskFile(
				path,
				withFile(path, () => openSync(full, "r")),
			);
		this.#makeParent(full);
		// Without "create only if missing" there is no flag for reading and writing that keeps what is there.
		return new DiskFile(path, openSync(full, existsSync(full) ? "r+" : "w+", 0o640));
	}

	list(path: string): string[] {
		try {
			return readdirSync(this.#full(path)).sort();
		} catch (error) {
			if (isMissing(error)) return [];
			throw error;
		}
	}

	makeFolder(path: string): void {
		mkdirSync(this.#full(path), { recursive: true });
	}

	rename(from: string, to: string): void {
		const target = this.#full(to);
		this.#makeParent(target);
		withFile(from, () => renameSync(this.#full(from), target));
	}

	link(from: string, to: string): void {
		const target = this.#full(to);
		this.#makeParent(target);
		withFile(from, () => linkSync(this.#full(from), target));
	}

	remove(path: string): void {
		if (path === "") throw new Error("The folder of all files is not removed");
		rmSync(this.#full(path), { recursive: true, force: true });
	}

	syncFolder(path: string): void {
		const descriptor = withFile(path, () => openSync(this.#full(path), "r"));
		try {
			fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
	}

	free(): number {
		const { bavail, bsize } = statfsSync(this.root);
		return bavail * bsize;
	}

	capacity(): number {
		const { blocks, bsize } = statfsSync(this.root);
		return blocks * bsize;
	}
}
