import { BlockFile, limitOf } from "./part-reader.ts";
import type { Marks } from "./marks.ts";
import type { DataPart } from "./part.ts";
import { indexFileName, type SkipIndex } from "./indexes/index.ts";

/** Reads the granules of a skipping index of one part. */
export class IndexReader<Granule = unknown> {
	readonly #index: SkipIndex<Granule>;
	readonly #file: BlockFile;
	readonly #marks: Marks;
	readonly #version: number;

	private constructor(part: DataPart, index: SkipIndex<Granule>, extension: string, version: number) {
		const name = indexFileName(index.description);
		const path = `${part.path}/${name}${extension}`;
		this.#index = index;
		this.#file = new BlockFile(part.files.open(path, "read"), path);
		this.#marks = part.marks(name);
		this.#version = version;
	}

	/** Gives nothing if the part was written before the index was added. */
	static open<Granule>(part: DataPart, index: SkipIndex<Granule>): IndexReader<Granule> | undefined {
		const name = indexFileName(index.description);
		const format = index.formats.findLast(({ extension }) => part.has(name + extension));
		return format && new IndexReader(part, index, format.extension, format.version);
	}

	read(mark: number): Granule {
		const marks = this.#marks;
		const file = this.#file;
		const place = (at: number) => (at < marks.count ? { block: marks.block(at), inside: marks.inside(at) } : file.end);
		const stop = place(mark + 1);
		return this.#index.read(file.read(place(mark), stop, limitOf(marks, mark + 1, stop, file.end.block)), this.#version);
	}

	close(): void {
		this.#file.close();
	}
}
