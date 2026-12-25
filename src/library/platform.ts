import type { EngineOptions } from "../engine.ts";

/** What the place where the library runs can do for an engine. */
export interface Platform {
	/** Options for an engine with its data in a folder, or in memory without one. */
	options(path: string | undefined): EngineOptions;
}

/** A browser, or another place without files and sockets. */
let platform: Platform = {
	options(path) {
		if (path !== undefined) throw new TypeError("A path needs a disk, which is there in Node.js. Give `files` instead.");
		return { web: { fetch: (input, init) => fetch(input, init) } };
	},
};

export const currentPlatform = (): Platform => platform;

export function usePlatform(other: Platform): void {
	platform = other;
}
