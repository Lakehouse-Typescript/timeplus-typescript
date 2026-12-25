import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { randomUuid } from "../common/uuid.ts";
import { completeFiles } from "./complete-files.ts";
import type { DefinitionHistory } from "./definition-history.ts";
import type { Files } from "./files.ts";
import type { TableId } from "./table.ts";

interface Version<Definition> {
	/** Counts from 1. */
	readonly version: number;
	/** In milliseconds since 1970. */
	readonly modified: number;
	readonly modifiedBy: string;
	readonly definition: Definition;
}

/** Something that was made with a statement, and how it changed. A change makes a new object of this. */
export interface Stored<Definition> {
	readonly uuid: string;
	readonly database: string;
	readonly name: string;
	/** In milliseconds since 1970. */
	readonly created: number;
	readonly createdBy: string;
	/** The oldest one first. */
	readonly versions: readonly Version<Definition>[];
}

const MOST_VERSIONS = 10;

/** The last version of a definition. */
export function latest<Definition>({ versions }: Stored<Definition>): Version<Definition> {
	return versions.at(-1)!;
}

/** The versions with their statements, for `SHOW CREATE`. */
export function historyOf<Definition>(
	{ created, createdBy, versions }: Stored<Definition>,
	statementOf: (definition: Definition) => string,
): DefinitionHistory {
	const describe = ({ definition, ...rest }: Version<Definition>) => ({ ...rest, statement: statementOf(definition) });
	return { created, createdBy, versions: versions.map(describe) };
}

/** Keeps the definitions of things that are in a database but are no tables, such as tasks and alerts, each in a file of its own. */
export class DefinitionStore<Definition extends object> {
	readonly #files: Files;
	readonly #folder: string;
	/** By uuid. */
	readonly #all = new Map<string, Stored<Definition>>();

	constructor(files: Files, folder: string) {
		this.#files = files;
		this.#folder = folder;
		if (!files.exists(folder)) return;
		for (const file of completeFiles(files, folder)) {
			if (!file.endsWith(".json")) continue;
			const stored = JSON.parse(bytesToString(files.read(`${folder}/${file}`))) as Stored<Definition>;
			this.#all.set(stored.uuid, stored);
		}
	}

	#path(uuid: string): string {
		return `${this.#folder}/${uuid}.json`;
	}

	/** Sorted by database and name. */
	get all(): Stored<Definition>[] {
		const key = ({ database, name }: Stored<Definition>): string => `${database}\0${name}`;
		return [...this.#all.values()].sort((a, b) => (key(a) < key(b) ? -1 : 1));
	}

	find({ database, name }: TableId): Stored<Definition> | undefined {
		for (const stored of this.#all.values()) if (stored.name === name && stored.database === database) return stored;
		return undefined;
	}

	/** Whether this is still there and has not changed. */
	isLatest(stored: Stored<Definition>): boolean {
		return this.#all.get(stored.uuid) === stored;
	}

	/** Adds a definition, or a new version if there is one with the name. */
	put({ database, name }: TableId, definition: Definition, user: string): Stored<Definition> {
		const modified = Date.now();
		const { uuid, created, createdBy, versions } = this.find({ database, name }) ?? {
			uuid: randomUuid(),
			created: modified,
			createdBy: user,
			versions: [],
		};
		const next = { version: (versions.at(-1)?.version ?? 0) + 1, modified, modifiedBy: user, definition };
		const stored = { uuid, database, name, created, createdBy, versions: [...versions, next].slice(-MOST_VERSIONS) };
		this.#files.makeFolder(this.#folder);
		this.#files.write(this.#path(uuid), stringToBytes(JSON.stringify(stored)), { sync: true });
		this.#all.set(uuid, stored);
		return stored;
	}

	remove({ uuid }: Stored<Definition>): void {
		this.#all.delete(uuid);
		this.#files.remove(this.#path(uuid));
	}
}
