import { bytesToString, stringToBytes } from "../common/bstr.ts";
import type { Files } from "./files.ts";

/** A definition as it was after one of its changes. */
export interface DefinitionVersion {
	/** `CREATE` without the names of the table and its database, which may have changed since then. */
	readonly statement: string;
	/** Counts from 1. */
	readonly version: number;
	/** In milliseconds since 1970. */
	readonly modified: number;
	readonly modifiedBy: string;
}

/** Engines whose definitions Proton keeps in its metadata store, with their history. */
export const sharedEngines: ReadonlySet<string> = new Set([
	"Null",
	"View",
	"MaterializedView",
	"Stream",
	"ExternalStream",
	"ExternalTable",
	"Random",
	"Dictionary",
]);

/** When and by whom something was made, and how it changed. */
export interface DefinitionHistory {
	/** In milliseconds since 1970. */
	readonly created: number;
	readonly createdBy: string;
	/** The oldest one first. */
	readonly versions: readonly DefinitionVersion[];
}

const MOST_VERSIONS = 10;

/** The last definitions of each table, by its uuid, for `SHOW CREATE … SETTINGS show_multi_versions = 1`. */
export class DefinitionHistories {
	readonly #files: Files;

	constructor(files: Files) {
		this.#files = files;
	}

	#path(uuid: string): string {
		return `metadata/versions/${uuid}.json`;
	}

	find(uuid: string): DefinitionHistory | undefined {
		const path = this.#path(uuid);
		if (!this.#files.exists(path)) return undefined;
		try {
			return JSON.parse(bytesToString(this.#files.read(path))) as DefinitionHistory;
		} catch {
			// A table is worth more than its history, which begins again.
			return undefined;
		}
	}

	/** Older versions are forgotten when a table gets a new name. */
	add(uuid: string, statement: string, user: string, isRenamed = false): void {
		const modified = Date.now();
		const { created, createdBy, versions } = this.find(uuid) ?? { created: modified, createdBy: user, versions: [] };
		const next: DefinitionVersion = { statement, version: (versions.at(-1)?.version ?? 0) + 1, modified, modifiedBy: user };
		const history: DefinitionHistory = { created, createdBy, versions: isRenamed ? [next] : [...versions, next].slice(-MOST_VERSIONS) };
		this.#files.write(this.#path(uuid), stringToBytes(JSON.stringify(history)));
	}

	remove(uuid: string): void {
		this.#files.remove(this.#path(uuid));
	}
}
