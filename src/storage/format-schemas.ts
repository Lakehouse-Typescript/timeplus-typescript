import { type ByteString, bytesToString, stringToBytes } from "../common/bstr.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { FormatServices } from "../common/format-services.ts";
import { formatOfSchemaFile, NoSchemaFile, schemaPlace } from "../formats/format-schema.ts";
import { requireSchemaFormat } from "../formats/registry.ts";
import type { StoredObject } from "../interpreter/stored-objects.ts";
import { formatNode } from "../parser/index.ts";
import type { DefinitionHistory } from "./definition-history.ts";
import type { Files } from "./files.ts";
import { SCHEMA_FOLDER } from "./format-services.ts";

/** Where it is written down who made the schemas, one file for each. */
const HISTORY_FOLDER = "metadata/format_schemas";
const MOST_VERSIONS = 10;

/** A schema that was made with `CREATE FORMAT SCHEMA`. The statements in its history are just the text of the schema. */
interface Entry {
	readonly name: ByteString;
	readonly type: string;
	readonly history: DefinitionHistory;
}

export interface NewSchema {
	readonly name: ByteString;
	readonly type: string;
	readonly body: ByteString;
	readonly orReplace?: boolean;
	readonly ifNotExists?: boolean;
	readonly user: string;
}

const statementOf = (name: ByteString, type: string, body: ByteString): string =>
	formatNode({ kind: "create_format_schema", name, type, body });

/** Errors while something is done have the code and the text of what went wrong. */
function failed(code: "CANNOT_CREATE_FORMAT_SCHEMA" | "CANNOT_DELETE_FORMAT_SCHEMA", action: string, cause: unknown): DbError {
	const { code: number, message } = toDbError(cause);
	return new DbError(code, `Failed to ${action}: error_code=${number} error_message=${message}`);
}

/** The schemas that formats need, each in a file that has the name of the schema. */
export class FormatSchemas {
	readonly #files: Files;
	readonly #services: FormatServices;

	constructor(files: Files, services: FormatServices) {
		this.#files = files;
		this.#services = services;
	}

	#historyPath(name: ByteString, type: string): string {
		return `${HISTORY_FOLDER}/${encodeURIComponent(name)}.${type}.json`;
	}

	#entry(path: string): Entry | undefined {
		return this.#files.exists(path) ? (JSON.parse(bytesToString(this.#files.read(path))) as Entry) : undefined;
	}

	/** Those that were made with statements, sorted by their names. */
	get #entries(): Entry[] {
		const entries = this.#files.list(HISTORY_FOLDER).map((file) => this.#entry(`${HISTORY_FOLDER}/${file}`)!);
		return entries.sort((a, b) => (a.name === b.name ? (a.type < b.type ? -1 : 1) : a.name < b.name ? -1 : 1));
	}

	/** The files with schemas, whoever has put them there. */
	get #schemaFiles(): { file: string; name: ByteString; type: string }[] {
		return this.#files
			.list(SCHEMA_FOLDER)
			.filter((file) => !this.#files.isFolder(`${SCHEMA_FOLDER}/${file}`))
			.map((file) => ({ file, name: file.replace(/(?<=.)\.[^.]*$/, ""), type: formatOfSchemaFile(file) }));
	}

	/** What `SHOW FORMAT SCHEMAS` and `SHOW CREATE FORMAT SCHEMA` tell. */
	get storedObjects(): StoredObject[] {
		const objects: StoredObject[] = this.#entries.map(({ name, type, history }) => ({
			name,
			type,
			history: {
				...history,
				versions: history.versions.map((version) => ({ ...version, statement: statementOf("", type, version.statement) })),
			},
		}));
		for (const { file, name, type } of this.#schemaFiles) {
			const statement = statementOf(name, type, bytesToString(this.#files.read(`${SCHEMA_FOLDER}/${file}`)));
			const known = objects.findIndex((object) => object.name === name && object.type === type);
			if (known < 0) objects.push({ name, type, statement });
			else objects[known] = { ...objects[known]!, statement };
		}
		return objects;
	}

	create({ name, type, body, orReplace = false, ifNotExists = false, user }: NewSchema): void {
		const text = body.replace(/^[\t-\r ]+|[\t-\r ]+$/g, "");
		if (text === "") throw new DbError("BAD_ARGUMENTS", "Format schema body cannot be empty");
		const historyPath = this.#historyPath(name, type);
		const entry = this.#entry(historyPath);
		if (entry && !orReplace) {
			if (ifNotExists) return;
			throw new DbError("FORMAT_SCHEMA_ALREADY_EXISTS", `${type} format schema ${name} already exists`);
		}
		try {
			this.#write(name, type, text, { orReplace, ifNotExists });
		} catch (error) {
			throw failed("CANNOT_CREATE_FORMAT_SCHEMA", `create format schema ${name}`, error);
		}
		const modified = Date.now();
		const { created, createdBy, versions } = entry?.history ?? { created: modified, createdBy: user, versions: [] };
		const next = { statement: text, version: (versions.at(-1)?.version ?? 0) + 1, modified, modifiedBy: entry ? user : "" };
		const changed: Entry = { name, type, history: { created, createdBy, versions: [...versions, next].slice(-MOST_VERSIONS) } };
		this.#files.write(historyPath, stringToBytes(JSON.stringify(changed)), { sync: true });
	}

	#write(name: ByteString, type: string, text: ByteString, { orReplace, ifNotExists }: { orReplace: boolean; ifNotExists: boolean }): void {
		const { checkSchema } = requireSchemaFormat(type);
		const { path } = schemaPlace(name, type, false, this.#services);
		try {
			checkSchema(text);
		} catch (error) {
			throw toDbError(error).addMessage(`${type} schema ${name} was invalid`);
		}
		const full = `${SCHEMA_FOLDER}/${path}`;
		if (this.#files.exists(full) && !orReplace) {
			if (ifNotExists) return;
			throw new DbError("FORMAT_SCHEMA_ALREADY_EXISTS", `Format schema ${name} of type ${type} already exists`);
		}
		const slash = path.lastIndexOf("/");
		if (slash >= 0 && !this.#files.isFolder(`${SCHEMA_FOLDER}/${path.slice(0, slash)}`)) throw new NoSchemaFile(this.#services, path);
		this.#files.write(full, stringToBytes(text), { sync: true });
	}

	remove(name: ByteString, type: string, ifExists: boolean): void {
		try {
			const found = this.#findFile(name, type);
			if (!found) {
				if (ifExists) return;
				throw new DbError("UNKNOWN_FORMAT_SCHEMA", `Format schema ${name}${type === "" ? "" : ` of type ${type}`} doesn't exists`);
			}
			this.#files.remove(`${SCHEMA_FOLDER}/${found.path}`);
			this.#files.remove(this.#historyPath(name, found.type));
		} catch (error) {
			throw failed("CANNOT_DELETE_FORMAT_SCHEMA", `delete format schema ${name} format ${type}`, error);
		}
	}

	#findFile(name: ByteString, type: string): { path: string; type: string } | undefined {
		if (type !== "") {
			requireSchemaFormat(type);
			const { path } = schemaPlace(name, type, false, this.#services);
			return this.#files.exists(`${SCHEMA_FOLDER}/${path}`) ? { path, type } : undefined;
		}
		const found = this.#schemaFiles.filter((schema) => schema.name === name);
		if (found.length > 1) {
			throw new DbError("AMBIGUOUS_FORMAT_SCHEMA", `Multiple format schemas with name \`${name}\` exists, please specify TYPE`);
		}
		return found[0] && { path: found[0].file, type: found[0].type };
	}
}
