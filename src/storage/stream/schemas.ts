import type { Header } from "../../common/block.ts";
import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { type DataType, parseType } from "../../types/index.ts";
import type { Files } from "../files.ts";

/** A column of a stream. Its name changes with `RENAME COLUMN`, but it stays the same column. */
interface StreamColumn {
	name: string;
	readonly type: DataType;
}

/** The columns from a version of the definition on. */
interface StreamSchema {
	readonly version: number;
	readonly columns: readonly StreamColumn[];
}

interface SavedSchemas {
	/** Version of the definition as it is now. */
	readonly version: number;
	readonly schemas: readonly { readonly version: number; readonly columns: readonly (readonly [name: string, type: string])[] }[];
}

const isSame = (columns: readonly StreamColumn[], header: Header): boolean =>
	columns.length === header.length && columns.every(({ name, type }, i) => name === header[i]!.name && type.equals(header[i]!.type));

/** The one name that differs between two lists of columns, if all else is the same. */
function renameBetween(columns: readonly StreamColumn[], header: Header): { from: string; to: string } | undefined {
	if (columns.length !== header.length || !columns.every(({ type }, i) => type.equals(header[i]!.type))) return undefined;
	const changed = columns.flatMap(({ name }, i) => (name === header[i]!.name ? [] : [{ from: name, to: header[i]!.name }]));
	return changed.length === 1 ? changed[0] : undefined;
}

/**
 * Remembers which columns a stream had in each version of its definition, since records of the log only say which version they were
 * written with. Kept in `schemas.json` as soon as there is a second version.
 */
export class SchemaHistory {
	readonly #files: Files | undefined;
	readonly #path: string;
	readonly #schemas: StreamSchema[] = [];
	#version = 1;

	/** `current` are the columns of the definition as it was loaded. Without `files` nothing is written down. */
	constructor(files: Files | undefined, folder: string, current: Header) {
		this.#files = files;
		this.#path = `${folder}/schemas.json`;
		if (files?.exists(this.#path)) this.#load(JSON.parse(bytesToString(files.read(this.#path))));
		const last = this.#schemas.at(-1);
		if (!last) {
			this.#schemas.push({ version: 1, columns: current.map(({ name, type }) => ({ name, type })) });
			return;
		}
		if (isSame(last.columns, current)) return;
		// The definition was saved, but the engine ended before this file was.
		const renamed = renameBetween(last.columns, current);
		this.change(this.#version + 1, current, renamed && [renamed]);
	}

	#load({ version, schemas }: SavedSchemas): void {
		const known = new Map<string, StreamColumn>();
		for (const { version, columns } of schemas) {
			this.#schemas.push({
				version,
				columns: columns.map(([name, type]) => {
					let column = known.get(name);
					if (!column) known.set(name, (column = { name, type: parseType(type) }));
					return column;
				}),
			});
		}
		this.#version = version;
	}

	/** Version of the newest definition. */
	get version(): number {
		return this.#version;
	}

	#find(version: number): StreamSchema {
		return this.#schemas.findLast((schema) => schema.version <= version) ?? this.#schemas[0]!;
	}

	/** Writes down that the definition has changed. */
	change(version: number, header: Header, renames: readonly { readonly from: string; readonly to: string }[] = []): void {
		const last = this.#schemas.at(-1)!;
		for (const { from, to } of renames) {
			const column = last.columns.find(({ name }) => name === from);
			if (column) column.name = to;
		}
		this.#version = version;
		if (!isSame(last.columns, header)) {
			const columns = header.map(({ name, type }) => last.columns.find((column) => column.name === name) ?? { name, type });
			this.#schemas.push({ version, columns });
		}
		this.#save();
	}

	#save(): void {
		const saved: SavedSchemas = {
			version: this.#version,
			schemas: this.#schemas.map(({ version, columns }) => ({ version, columns: columns.map(({ name, type }) => [name, type.name]) })),
		};
		this.#files?.write(this.#path, stringToBytes(JSON.stringify(saved)), { sync: true });
	}

	/**
	 * Gives the columns of each version in the names that they have now. That stays so for the caller when a column is renamed later.
	 * Columns that are added later have no name.
	 */
	view(): (version: number) => Header {
		const names = new Map(this.#schemas.flatMap(({ columns }) => columns).map((column) => [column, column.name]));
		return (version) => this.#find(version).columns.map((column) => ({ name: names.get(column) ?? "", type: column.type }));
	}
}
