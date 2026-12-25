import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { AlterNamedCollectionQuery, CreateNamedCollectionQuery, Expression, LiteralValue } from "../parser/ast.ts";
import { formatLiteral, formatNode, parseStatement } from "../parser/index.ts";
import { completeFiles } from "./complete-files.ts";
import { escapeFileName, unescapeFileName } from "./file-name.ts";
import type { Files } from "./files.ts";

const folder = "named_collections";

interface Entry {
	readonly value: string;
	/** Whether a query may give another value; as the setting says if it is left out. */
	readonly overridable?: boolean | undefined;
}

const textOf = (value: LiteralValue): string => (value.type === "string" ? value.value : formatLiteral(value));

/** Arguments of table functions and engines under a name, made by `CREATE NAMED COLLECTION`. */
export class NamedCollection {
	readonly name: string;
	readonly #entries: ReadonlyMap<string, Entry>;

	constructor(name: string, entries: Iterable<readonly [string, Entry]>) {
		this.name = name;
		this.#entries = new Map([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
	}

	static of({ name, changes, overridable = {} }: Pick<CreateNamedCollectionQuery, "name" | "changes" | "overridable">): NamedCollection {
		return new NamedCollection(
			name,
			changes.map((change) => [change.name, { value: textOf(change.value), overridable: overridable[change.name] }]),
		);
	}

	get entries(): ReadonlyMap<string, Entry> {
		return this.#entries;
	}

	get(key: string): string | undefined {
		return this.#entries.get(key)?.value;
	}

	/** The statement that makes it. */
	definition(showSecrets = true): string {
		const text = (value: string): LiteralValue => ({ type: "string", value: showSecrets ? value : "[HIDDEN]" });
		const entries = [...this.#entries];
		return formatNode({
			kind: "create_named_collection",
			name: this.name,
			changes: entries.map(([name, { value }]) => ({ name, value: text(value) })),
			overridable: Object.fromEntries(
				entries.flatMap(([name, { overridable }]) => (overridable === undefined ? [] : [[name, overridable]])),
			),
		});
	}

	altered({ changes, overridable, deleteKeys }: AlterNamedCollectionQuery): NamedCollection {
		const names = changes.map((change) => change.name);
		const twice = names.find((name, i) => names.indexOf(name) !== i);
		if (twice !== undefined) {
			throw new DbError("BAD_ARGUMENTS", `Value with key \`${twice}\` is used twice in the SET query (collection name: ${this.name})`);
		}
		const entries = new Map(this.#entries);
		for (const [name, entry] of NamedCollection.of({ name: this.name, changes, ...(overridable && { overridable }) }).entries) {
			entries.set(name, { value: entry.value, overridable: entry.overridable ?? entries.get(name)?.overridable });
		}
		for (const key of deleteKeys) {
			if (entries.delete(key)) continue;
			throw new DbError("BAD_ARGUMENTS", `Cannot delete key \`${key}\` because it does not exist in collection`);
		}
		if (entries.size === 0) throw new DbError("BAD_ARGUMENTS", `Named collection cannot be empty (collection name: ${this.name})`);
		return new NamedCollection(this.name, entries);
	}

	/** Takes other values from `key = value` in the arguments of a call. */
	withValues(values: Iterable<readonly [string, string]>, settings: Settings): NamedCollection {
		const byDefault = settings.bool("allow_named_collection_override_by_default");
		const entries = new Map(this.#entries);
		for (const [key, value] of values) {
			const known = entries.get(key);
			if (!(known?.overridable ?? byDefault)) throw new DbError("BAD_ARGUMENTS", `Override not allowed for '${key}'`);
			entries.set(key, { ...known, value });
		}
		return new NamedCollection(this.name, entries);
	}
}

/** All of them, kept as statements in files. */
export class NamedCollections implements Iterable<NamedCollection> {
	readonly #files: Files;
	readonly #collections = new Map<string, NamedCollection>();

	constructor(files: Files) {
		this.#files = files;
		if (!files.exists(folder)) return;
		for (const file of completeFiles(files, folder)) {
			if (!file.endsWith(".sql")) continue;
			const name = unescapeFileName(file.slice(0, -".sql".length));
			const query = parseStatement(bytesToString(files.read(`${folder}/${file}`)));
			if (query.kind === "create_named_collection") this.#collections.set(name, NamedCollection.of(query));
		}
	}

	*[Symbol.iterator](): Iterator<NamedCollection> {
		for (const name of [...this.#collections.keys()].sort()) yield this.#collections.get(name)!;
	}

	find(name: string): NamedCollection | undefined {
		return this.#collections.get(name);
	}

	get(name: string): NamedCollection {
		const collection = this.#collections.get(name);
		if (!collection) throw new DbError("NAMED_COLLECTION_DOESNT_EXIST", `Named collection ${name} not found`);
		return collection;
	}

	create(query: CreateNamedCollectionQuery): void {
		if (!this.#collections.has(query.name)) this.#keep(NamedCollection.of(query));
		else if (!query.ifNotExists) {
			throw new DbError("NAMED_COLLECTION_ALREADY_EXISTS", `A named collection \`${query.name}\` already exists`);
		}
	}

	alter(query: AlterNamedCollectionQuery): void {
		const collection = this.#collections.get(query.name);
		if (collection) this.#keep(collection.altered(query));
		else if (!query.ifExists) {
			throw new DbError("NAMED_COLLECTION_DOESNT_EXIST", `Cannot update collection \`${query.name}\`, because it doesn't exist`);
		}
	}

	/** Nothing happens if there is none with the name. */
	remove(name: string): void {
		if (this.#collections.delete(name)) this.#files.remove(this.#path(name));
	}

	#path(name: string): string {
		return `${folder}/${escapeFileName(name)}.sql`;
	}

	#keep(collection: NamedCollection): void {
		this.#files.write(this.#path(collection.name), stringToBytes(collection.definition()), { sync: true });
		this.#collections.set(collection.name, collection);
	}
}

/** The name in the first of some arguments, if a collection may be meant. */
export function collectionName(args: readonly Expression[]): string | undefined {
	const first = args[0];
	return first?.kind === "identifier" ? first.parts.join(".") : undefined;
}
