import { stringToBytes } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import type { Background, Engine, QueryContext } from "../interpreter/context.ts";
import type { CreateQuery } from "../parser/ast.ts";
import { savedText } from "./definition-text.ts";
import { escapeFileName } from "./file-name.ts";
import type { Files } from "./files.ts";
import { nameOf, nameWithUuid, type Table, type TableId } from "./table.ts";
import type { FreeOptions } from "./table-users.ts";

/** Folder with the definitions of dropped tables whose data are still there, and of tables that are being made. */
export const DROPPED = "metadata_dropped";
/** Milliseconds until data that could not be removed are tried again. */
const RETRY_INTERVAL = 5000;

/** Where the definition of a dropped table waits for the end of its data. */
export const droppedPath = ({ database, name, uuid }: TableId): string =>
	`${DROPPED}/${escapeFileName(database)}.${escapeFileName(name)}.${uuid}.sql`;

export interface FormerTablesOptions {
	readonly files: Files;
	readonly background: Background;
	readonly log: Engine["log"];
}

async function untilUnused(table: Table, options: FreeOptions): Promise<void> {
	await table.users.whenFree(options);
	await table.whenUnread();
}

/**
 * Tables that no database has any more, while queries may still use them. The data of a dropped one go away when the last of these queries
 * is over, or with the next start of the program. Only for tables with uuids: a new table with the same name has files of its own.
 */
export class FormerTables {
	readonly #options: FormerTablesOptions;
	/** Dropped tables whose data are still there. */
	readonly #dropped = new Map<Table, PromiseWithResolvers<void>>();
	readonly #detached = new Set<Table>();
	#isStopped = false;

	constructor(options: FormerTablesOptions) {
		this.#options = options;
	}

	/** Notes that a table is going to be made. If the program ends before `end` is called, the next start removes what is there of it. */
	begin(id: TableId, definition: CreateQuery): { end(): void } {
		const { files } = this.#options;
		const path = droppedPath(id);
		files.write(path, stringToBytes(savedText(definition)));
		return { end: () => files.remove(path) };
	}

	/** Removes the data of a table that was dropped, now or as soon as no other query uses it. */
	async drop(table: Table, { root }: QueryContext): Promise<void> {
		this.#dropped.set(table, Promise.withResolvers());
		if (table.users.isFree(root) && !table.isRead) await this.#remove(table);
		else void untilUnused(table, { except: root }).then(() => this.#remove(table));
	}

	async #remove(table: Table): Promise<void> {
		if (this.#isStopped) return;
		const { files, background, log } = this.#options;
		const { id } = table;
		try {
			await table.drop();
			files.remove(droppedPath(id));
		} catch (error) {
			if (this.#isStopped) return;
			log("error", "DatabaseCatalog", `Cannot drop table ${nameWithUuid(id)}. Will retry later. ${error}`);
			background.schedule(() => this.#remove(table), RETRY_INTERVAL, nameOf(id));
			return;
		}
		this.#dropped.get(table)?.resolve();
		this.#dropped.delete(table);
	}

	/** Remembers a detached table until no other query uses it. */
	detach(table: Table, { root }: QueryContext): void {
		if (table.users.isFree(root) && !table.isRead) return;
		this.#detached.add(table);
		void untilUnused(table, { except: root }).then(() => this.#detached.delete(table));
	}

	/** Waits until the data of a dropped table are gone, or until nobody uses a detached one. */
	async waitFor(table: Table, context: QueryContext): Promise<void> {
		const { root } = context;
		const { signal } = root.abort;
		const gone = this.#dropped.get(table)?.promise ?? untilUnused(table, { except: root, signal });
		await new Promise<void>((resolve) => {
			signal.addEventListener("abort", () => resolve(), { once: true });
			void gone.then(() => resolve());
		});
		root.checkCancelled();
	}

	/** Waits until nobody uses the detached table with a uuid any more. */
	async waitForUuid(uuid: string, context: QueryContext): Promise<void> {
		for (const table of this.#detached) if (table.id.uuid === uuid) await this.waitFor(table, context);
	}

	/** Throws if there cannot be a table with this uuid, since the files belong to one that is still in use. */
	checkUuid(uuid: string): void {
		if ([...this.#detached].some(({ id }) => id.uuid === uuid)) {
			throw new DbError(
				"STREAM_ALREADY_EXISTS",
				`Cannot attach stream with UUID ${uuid}, because it was detached but still used by some query. Retry later.`,
			);
		}
		// Also if it was not possible to remove the data before the last end of the program.
		if (this.#options.files.list(DROPPED).some((file) => file.endsWith(`.${uuid}.sql`))) {
			throw new DbError(
				"STREAM_ALREADY_EXISTS",
				`Mapping for stream with UUID=${uuid} already exists. It happened due to UUID collision, most likely because some not random UUIDs were manually specified in CREATE queries.`,
			);
		}
	}

	/** Throws if queries use detached tables of a database, which would be loaded twice if the database came back. */
	checkDatabase(name: string): void {
		if (![...this.#detached].some(({ id }) => id.database === name)) return;
		const message = `Database ${name} cannot be detached, because some tables are still in use. Retry later.`;
		throw new DbError("DATABASE_NOT_EMPTY", message);
	}

	/** Leaves what is still there to the next start. */
	stop(): void {
		this.#isStopped = true;
		for (const { resolve } of this.#dropped.values()) resolve();
	}
}
