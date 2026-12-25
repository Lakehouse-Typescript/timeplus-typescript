import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { requireFormatOfFile } from "../../formats/registry.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { CreateQuery } from "../../parser/ast.ts";
import { ColumnsDescription } from "../columns.ts";
import { RemoteDatabase, registerDatabaseEngine } from "../external/database.ts";
import { metadataOf } from "../rows-table.ts";
import { isUserFolder, normalPath, relativePath, type UserFiles } from "../user-files.ts";
import { userFileTable } from "./file.ts";

/** The engine `Filesystem`: the files of a folder are tables, whose names are the paths from there. */

const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);
const isBelow = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

/** The folder that a definition names; empty if it names none. */
function readFolder({ storage }: CreateQuery): string {
	const args = storage?.engine?.args ?? [];
	if (args.length > 1) throw wrong("Filesystem database requires at most 1 argument: filesystem_path");
	const [folder] = args;
	if (!folder) return "";
	if (folder.kind !== "literal") throw wrong("Database engine Filesystem requested literal argument.");
	if (folder.value.type !== "string") throw new DbError("BAD_GET", `Bad get: has ${folder.value.type}, requested String`);
	return decodeUtf8(folder.value.value);
}

class FilesystemDatabase extends RemoteDatabase {
	readonly engine = "Filesystem";
	declare readonly changes?: undefined;
	readonly #place: UserFiles;
	/** Absolute, without a slash at the end. */
	readonly #folder: string;

	constructor(definition: CreateQuery, place: UserFiles) {
		super(definition);
		this.#place = place;
		const given = readFolder(definition);
		this.#folder = normalPath(given.startsWith("/") ? given : `${place.folder}/${given}`);
		const shown = given === "" || given.endsWith("/") ? `${this.#folder}/` : this.#folder;
		const engine = definition.storage!.engine!;
		engine.args = [{ kind: "literal", value: { type: "string", value: encodeUtf8(shown) } }];
		delete definition.storage!.settings;
	}

	async open(): Promise<void> {
		const { files, folder, anywhere } = this.#place;
		if (!anywhere && !isBelow(this.#folder, folder)) throw wrong(`Path must be inside user-files path: ${encodeUtf8(folder)}`);
		// The folder of the user may be made later, with the first file.
		if (this.#folder !== folder && !files.exists(relativePath(this.#place, this.#folder))) {
			throw wrong(`Path does not exist: ${encodeUtf8(this.#folder)}`);
		}
	}

	/** Tables are only made for those who know the name. */
	override tableNames(): Iterable<string> {
		return [];
	}

	async fetch(names: ReadonlySet<string> | undefined, context: QueryContext): Promise<void> {
		for (const name of names ?? []) {
			const path = normalPath(`${this.#folder}/${decodeUtf8(name)}`);
			if (this.tables.has(name) && this.#place.files.exists(relativePath(this.#place, path))) continue;
			this.tables.delete(name);
			if (!this.#canBeTable(path)) continue;
			const file = encodeUtf8(path);
			const format = { name: requireFormatOfFile(file), compression: "auto" };
			this.tables.set(
				name,
				await userFileTable({ database: this.name, name }, metadataOf(new ColumnsDescription([])), file, format, context),
			);
		}
	}

	#canBeTable(path: string): boolean {
		const { files, folder, anywhere } = this.#place;
		if (!anywhere && !isBelow(path, folder)) throw new DbError("PATH_ACCESS_DENIED", `File is not inside ${encodeUtf8(folder)}/`);
		return /[*?{]/.test(path) || (files.exists(relativePath(this.#place, path)) && !isUserFolder(this.#place, path));
	}
}

registerDatabaseEngine("Filesystem", (definition, engine) => new FilesystemDatabase(definition, engine.userFiles));
