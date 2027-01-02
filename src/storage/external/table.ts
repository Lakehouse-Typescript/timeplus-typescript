import { DbError, toDbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { AlterCommand } from "../../parser/ast.ts";
import type { ColumnsDescription } from "../columns.ts";
import type { EngineArguments } from "../engines/registry.ts";
import { type CheckViews, Table, type TableFeatures, type TableMetadata } from "../table.ts";
import type { ExternalSettings } from "./settings.ts";

/** What stands behind `CREATE EXTERNAL TABLE`: a table whose rows are in another system. */

export interface ExternalTableArguments extends EngineArguments {
	/** The columns and the partition key of the statement, both empty if it has no columns. */
	readonly metadata: TableMetadata;
	readonly settings: ExternalSettings;
	/** Of the engine itself, not of the user who makes the table. It has the settings `s3_…` that the statement gives. */
	readonly context: QueryContext;
}

export interface ExternalTableType {
	/** Throws if the settings are wrong. Asks the other system for columns only in {@link ExternalTable.fetchColumns}. */
	create(given: ExternalTableArguments): ExternalTable | Promise<ExternalTable>;
}

const types = new Map<string, ExternalTableType>();

/** Makes `SETTINGS type = 'name'` known. */
export function registerExternalTableType(name: string, type: ExternalTableType): void {
	types.set(name, type);
}

export function externalTableType(name: string): ExternalTableType {
	const type = types.get(name);
	if (!type) throw new DbError("UNKNOWN_TYPE", `Unknown external table type ${name}`);
	return type;
}

const retryDelay = 5000;

export abstract class ExternalTable extends Table {
	readonly engine = "ExternalTable";
	readonly settings: ExternalSettings;
	/** For what the table does by itself; each query brings its own. */
	protected readonly context: QueryContext;
	readonly #isLoaded: boolean;
	#isReady = false;
	#isClosed = false;
	#retry: ReturnType<typeof setTimeout> | undefined;

	constructor({ id, metadata, settings, context, attach }: ExternalTableArguments) {
		super(id, metadata);
		this.settings = settings;
		this.context = context;
		this.#isLoaded = attach;
	}

	override get features(): TableFeatures {
		return { external: true, insertBlocks: "as read" };
	}

	/** False until the columns are known. Views wait for it. */
	override get isReady(): boolean {
		return this.#isReady;
	}

	/**
	 * Asks the other system for the columns, which count more than those of the statement. Gives nothing if the type does not do that.
	 * It should not wait for long, since the start of the engine waits for it.
	 */
	protected fetchColumns(): Promise<ColumnsDescription | undefined> | undefined {
		return undefined;
	}

	/** Only the comment can be changed. */
	override checkAlter(commands: readonly AlterCommand[], context: QueryContext, checkViews: CheckViews): void | Promise<void> {
		if (commands.some(({ kind }) => kind === "modify_setting" || kind === "reset_setting")) {
			throw new DbError("BAD_ARGUMENTS", "Cannot alter settings, because the engine doesn't support settings changes");
		}
		return super.checkAlter(commands, context, checkViews);
	}

	/** Tells the log of the server something about this table. */
	protected log(level: "error" | "warning" | "information", message: string): void {
		this.context.engine.log(level, "ExternalTable", message);
	}

	get #name(): string {
		return `${this.id.database}.${this.id.name}`;
	}

	async #findColumns(): Promise<void> {
		const columns = await this.fetchColumns();
		if (this.#isClosed) return;
		if (columns && columns.size > 0) this.metadata = { ...this.metadata, columns };
		else if (this.metadata.columns.size === 0) {
			const found = "none fetched from the remote system nor declared at create time";
			const effect = "materialized views writing to it will fail with no matching columns";
			this.log("warning", `External table \`${this.#name}\` has an empty schema (${found}); ${effect}`);
		}
		this.#isReady = true;
	}

	/** A new table fails if its columns cannot be found. One that was there before must not keep the engine from starting. */
	override async startup(): Promise<void> {
		try {
			await this.#findColumns();
		} catch (error) {
			const { codeName, message } = toDbError(error);
			if (!this.#isLoaded) throw new DbError(codeName, `Failed to create stream '${this.#name}', error=${message}`);
			this.log("error", `Failed to fetch table structure for ${this.#name}, error: ${message}. Will keep retrying in background`);
			this.#tryLater();
		}
	}

	#tryLater(): void {
		if (this.#isClosed) return;
		this.#retry = setTimeout(async () => {
			try {
				await this.#findColumns();
			} catch (error) {
				this.log("error", `Failed to fetch table structure for ${this.#name}, will retry: ${toDbError(error).message}`);
				this.#tryLater();
			}
		}, retryDelay);
		// A program that has nothing else to do may end.
		(this.#retry as { unref?(): void }).unref?.();
	}

	override shutdown(_dropping?: boolean): void | Promise<void> {
		this.#isClosed = true;
		clearTimeout(this.#retry);
	}
}
