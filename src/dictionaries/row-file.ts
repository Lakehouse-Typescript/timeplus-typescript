import type { Column } from "../columns/index.ts";
import { randomUuid } from "../common/uuid.ts";
import { serializeKeys } from "../processors/hash-table/packing.ts";
import type { OpenFile } from "../storage/files.ts";
import { normalPath, relativePath, type UserFiles } from "../storage/user-files.ts";

/** Bytes that are copied at once. */
const PIECE = 2 ** 20;

/** Rows that would take too much room in memory, one after the other in a file. It is only made when it is needed. */
export class RowFile {
	readonly #files: UserFiles;
	readonly #folder: string;
	#file: OpenFile | undefined;
	#path = "";

	/** A relative path starts from the folder of the user. That one is also taken if the path is outside of all files here. */
	constructor(files: UserFiles, folder: string) {
		this.#files = files;
		const path = normalPath(folder.startsWith("/") ? folder : `${files.folder}/${folder}`);
		this.#folder = path.startsWith(`${files.root}/`) ? path : files.folder;
	}

	get size(): number {
		return this.#file?.size() ?? 0;
	}

	#open(): OpenFile {
		this.#path = relativePath(this.#files, `${this.#folder}/rows-${randomUuid()}.bin`);
		return this.#files.files.open(this.#path, "write");
	}

	/** Writes rows at the end. Returns where each begins, and where the last one ends. */
	append(columns: readonly Column[], rows: number): Float64Array {
		this.#file ??= this.#open();
		const start = this.#file.size();
		const { chars, offsets } = serializeKeys(columns, rows);
		this.#file.append(chars.subarray(0, offsets[rows]!));
		return Float64Array.from({ length: rows + 1 }, (_, row) => start + offsets[row]!);
	}

	/** Gives the bytes of some rows one after the other, and where each begins there. */
	read(starts: Float64Array, lengths: Uint32Array): { readonly bytes: Uint8Array; readonly places: Uint32Array } {
		const places = new Uint32Array(starts.length);
		let size = 0;
		for (const [i, length] of lengths.entries()) {
			places[i] = size;
			size += length;
		}
		const bytes = new Uint8Array(size);
		// Rows that follow each other are read together.
		for (let i = 0; i < starts.length; ) {
			let next = i;
			let end = starts[i]!;
			while (next < starts.length && starts[next] === end && end - starts[i]! < PIECE) end += lengths[next++]!;
			bytes.set(this.#file!.read(starts[i]!, end - starts[i]!), places[i]);
			i = next;
		}
		return { bytes, places };
	}

	/** Writes some rows to a new file and forgets the others. Returns the same as {@link append}. */
	keepOnly(starts: Float64Array, lengths: Uint32Array): Float64Array {
		const [old, path] = [this.#file!, this.#path];
		const file = this.#open();
		const places = new Float64Array(starts.length + 1);
		for (let i = 0; i < starts.length; i++) {
			places[i] = file.size();
			file.append(old.read(starts[i]!, lengths[i]!));
		}
		places[starts.length] = file.size();
		old.close();
		this.#files.files.remove(path);
		this.#file = file;
		return places;
	}

	close(isRemoved: boolean): void {
		this.#file?.close();
		if (this.#file && isRemoved) this.#files.files.remove(this.#path);
		this.#file = undefined;
	}
}
