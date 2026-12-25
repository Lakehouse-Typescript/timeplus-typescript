import { MemoryFiles } from "../../src/storage/files.ts";

/** The files as an engine finds them that starts after another one was killed now. */
export function copyOf(files: MemoryFiles): MemoryFiles {
	const copy = new MemoryFiles();
	const walk = (folder: string): void => {
		for (const name of files.list(folder)) {
			const path = folder === "" ? name : `${folder}/${name}`;
			if (files.isFolder(path)) walk(path);
			else copy.write(path, files.read(path).slice());
		}
	};
	walk("");
	return copy;
}

/** Files that are copied before each change of one kind. */
export class CopiedFiles extends MemoryFiles {
	readonly copies: MemoryFiles[] = [];
	readonly #isMoment: (path: string) => boolean;

	/** `isMoment` tells from the path that a file is going to have. */
	constructor(isMoment: (path: string) => boolean) {
		super();
		this.#isMoment = isMoment;
	}

	override write(path: string, bytes: Uint8Array): void {
		if (this.#isMoment(path)) this.copies.push(copyOf(this));
		super.write(path, bytes);
	}

	override rename(from: string, to: string): void {
		if (this.#isMoment(to)) this.copies.push(copyOf(this));
		super.rename(from, to);
	}

	override link(from: string, to: string): void {
		if (this.#isMoment(to)) this.copies.push(copyOf(this));
		super.link(from, to);
	}
}
