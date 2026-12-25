import type { Files, OpenFile } from "../files.ts";

/** A folder of some files as files of their own. */
export class FolderFiles implements Files {
	readonly root: string | undefined;
	readonly #files: Files;
	readonly #folder: string;

	constructor(files: Files, folder: string) {
		this.#files = files;
		this.#folder = folder;
		this.root = files.root === undefined ? undefined : `${files.root.replace(/\/$/, "")}/${folder}`;
		files.makeFolder(folder);
	}

	#path(path: string): string {
		return `${this.#folder}/${path}`;
	}

	exists(path: string): boolean {
		return this.#files.exists(this.#path(path));
	}

	isFolder(path: string): boolean {
		return this.#files.isFolder(this.#path(path));
	}

	size(path: string): number {
		return this.#files.size(this.#path(path));
	}

	modified(path: string): number {
		return this.#files.modified(this.#path(path));
	}

	read(path: string): Uint8Array {
		return this.#files.read(this.#path(path));
	}

	write(path: string, bytes: Uint8Array, options?: { sync?: boolean }): void {
		this.#files.write(this.#path(path), bytes, options);
	}

	open(path: string, mode: "read" | "write"): OpenFile {
		return this.#files.open(this.#path(path), mode);
	}

	list(path: string): string[] {
		return this.#files.list(this.#path(path));
	}

	makeFolder(path: string): void {
		this.#files.makeFolder(this.#path(path));
	}

	rename(from: string, to: string): void {
		this.#files.rename(this.#path(from), this.#path(to));
	}

	link(from: string, to: string): void {
		this.#files.link(this.#path(from), this.#path(to));
	}

	remove(path: string): void {
		this.#files.remove(this.#path(path));
	}

	free(): number {
		return this.#files.free();
	}

	capacity(): number {
		return this.#files.capacity();
	}
}
