import { statSync } from "node:fs";
import { filesBeside, includedFile } from "./load.ts";
import type { ConfigNode } from "./node.ts";

/** How often the files are looked at, in milliseconds. */
const PAUSE = 2000;

/** All files that a configuration is made of. */
export const filesOf = (path: string, root: ConfigNode): string[] =>
	[path, ...filesBeside(path), includedFile(root)].filter((file) => file !== "");

function stateOf(files: readonly string[]): string {
	return files
		.map((file) => {
			const facts = statSync(file, { throwIfNoEntry: false });
			return facts ? `${file} ${facts.mtimeMs} ${facts.size}` : "";
		})
		.join("\n");
}

/** Looks at files from time to time, and calls `changed` when one of them is another than before. */
export class FileWatch {
	readonly #files: () => readonly string[];
	readonly #timer: NodeJS.Timeout;
	#state: string;

	constructor(files: () => readonly string[], changed: () => void) {
		this.#files = files;
		this.#state = stateOf(files());
		this.#timer = setInterval(() => {
			const before = this.#state;
			this.seen();
			if (this.#state !== before) changed();
		}, PAUSE);
		this.#timer.unref();
	}

	/** Takes the files as they are now for known. */
	seen(): void {
		this.#state = stateOf(this.#files());
	}

	stop(): void {
		clearInterval(this.#timer);
	}
}
