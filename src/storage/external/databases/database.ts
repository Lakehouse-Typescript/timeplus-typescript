import type { NameAndType } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import type { Engine, QueryContext } from "../../../interpreter/context.ts";
import type { CreateQuery, Expression, LiteralValue } from "../../../parser/ast.ts";
import { cloneNode } from "../../../parser/index.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { parseTypeNode } from "../../../types/index.ts";
import { backgroundContext } from "../../background-context.ts";
import type { DatabaseChanges } from "../../catalog.ts";
import { type CollectionKeys, checkKeys } from "../../collection-arguments.ts";
import type { ColumnsDescription } from "../../columns.ts";
import { escapeFileName, unescapeFileName } from "../../file-name.ts";
import type { NamedCollection } from "../../named-collections.ts";
import { metadataOf, pickColumns } from "../../rows-table.ts";
import { type ReadRequest, type Sink, Table, type TableId, type WriteOptions } from "../../table.ts";
import { RemoteDatabase } from "../database.ts";
import { databaseAddresses } from "./addresses.ts";

/** Databases of MySQL and PostgreSQL with all their tables. */

/** How the rows of a table over there are read and written. */
export interface RowAccess {
	read(table: Table, request: ReadRequest): PlanStep;
	write(header: readonly NameAndType[], context: QueryContext, options?: WriteOptions): Sink | Promise<Sink>;
	/** Columns that an `INSERT` does not name are left to the other server. */
	readonly leavesOutColumns: boolean;
}

class ForeignTable extends Table {
	readonly engine: string;
	readonly #rows: RowAccess;

	constructor(id: TableId, columns: ColumnsDescription, engine: string, rows: RowAccess) {
		super(id, metadataOf(columns));
		this.engine = engine;
		this.#rows = rows;
	}

	override read(request: ReadRequest): PlanStep {
		return this.#rows.read(this, request);
	}

	override leavesOutColumns(): boolean {
		return this.#rows.leavesOutColumns;
	}

	override async write(context: QueryContext, names?: readonly string[], options?: WriteOptions): Promise<Sink> {
		const wanted = names && this.#rows.leavesOutColumns ? names : this.metadata.columns.physical.map(({ name }) => name);
		return this.#rows.write(pickColumns(this, wanted), context, options);
	}
}

/** Where a database is. */
export interface DatabaseAddress {
	readonly servers: readonly { host: string; port: number; user: string; password: string; database: string; priority: number }[];
	readonly database: string;
}

interface AddressParts {
	readonly addresses: readonly { host: string; port: number }[];
	readonly user: string;
	readonly password: string;
	readonly database: string;
}

export const addressOf = ({ addresses, ...rest }: AddressParts): DatabaseAddress => ({
	servers: addresses.map((address) => ({ ...address, ...rest, priority: 0 })),
	database: rest.database,
});

const aliases = { user: "username", username: "user", database: "db", db: "database" };

/** The address in a named collection. */
export function addressIn(
	collection: NamedCollection,
	optional: CollectionKeys["optional"],
	{ settings }: QueryContext,
	port: number,
): DatabaseAddress {
	checkKeys(collection, { required: ["database", "db", "password", "user", "username"], optional, aliases });
	const either = (...keys: string[]): string => {
		for (const key of keys) {
			const value = collection.get(key);
			if (value !== undefined) return value;
		}
		throw new DbError("BAD_ARGUMENTS", keys.length > 1 ? `No such keys: ${keys.join(", ")}` : `No such key \`${keys[0]}\``);
	};
	const pattern = collection.get("addresses_expr");
	return addressOf({
		addresses: pattern
			? databaseAddresses(pattern, settings.number("glob_expansion_max_elements"), port)
			: [{ host: either("host", "hostname"), port: Number(either("port")) }],
		user: either("username", "user"),
		password: either("password"),
		database: either("db", "database"),
	});
}

/** The text of a literal. */
export function textOf(literal: LiteralValue): string {
	if (literal.type === "string") return literal.value;
	throw new DbError("BAD_GET", `Bad get: has ${literal.type}, requested String`);
}

/**
 * A database of another server. Its tables are not made or changed from here, but they can be left out: `DETACH` does it until the next
 * start, and `DROP` for good, with a file that says so.
 */
export abstract class ForeignDatabase<Place> extends RemoteDatabase {
	protected readonly home: Engine;
	/** Tables that are left out. */
	protected readonly hidden = new Set<string>();
	/** All tables that the other server has named when it was last asked for them. */
	protected listed: Iterable<string> = [];
	/** Undefined while the definition could not be read. */
	#place: Promise<Place> | undefined;
	readonly #folder: string;
	readonly #suffix: string;

	/** `suffix` is that of the files. */
	constructor(definition: CreateQuery, engine: Engine, suffix: string) {
		super(definition);
		if (definition.storage!.engine!.args.length === 0) {
			throw new DbError("BAD_ARGUMENTS", `Engine \`${definition.storage!.engine!.name}\` must have arguments`);
		}
		this.home = engine;
		this.#folder = `metadata/${escapeFileName(this.name)}`;
		this.#suffix = suffix;
		for (const file of engine.files.list(this.#folder)) {
			if (file.endsWith(suffix)) this.hidden.add(unescapeFileName(file.slice(0, -suffix.length)));
		}
	}

	/** Reads the definition, and puts the values of expressions into it. */
	protected abstract configure(context: QueryContext): Promise<Place>;
	protected abstract rowsOf(place: Place, table: string): RowAccess;
	/** The error for a table that the other server does not have. */
	protected abstract missing(table: string): DbError;
	/** What `CREATE STREAM` says. */
	protected abstract readonly refusal: string;

	protected place(context: QueryContext = backgroundContext(this.home)): Promise<Place> {
		if (!this.#place) {
			const place = this.configure(context);
			this.#place = place;
			place.catch(() => {
				this.#place = undefined;
			});
		}
		return this.#place;
	}

	async open(context: QueryContext, _isNew: boolean): Promise<void> {
		await this.place(context);
	}

	override table(name: string): Table | undefined {
		return this.hidden.has(name) ? undefined : super.table(name);
	}

	override tableNames(): Iterable<string> {
		return [...this.listed].filter((name) => this.table(name) !== undefined).sort();
	}

	protected makeTable(place: Place, name: string, columns: ColumnsDescription): Table {
		const table = new ForeignTable({ database: this.name, name }, columns, this.engine, this.rowsOf(place, name));
		const engine = cloneNode(this.definition.storage!.engine!);
		const text: Expression = { kind: "literal", value: { type: "string", value: name } };
		if (engine.args[0]!.kind === "identifier") {
			engine.args.push({ kind: "function", name: "equals", args: [{ kind: "identifier", parts: ["table"] }, text] });
		} else engine.args.splice(2, engine.args.length, text, ...engine.args.slice(2, 4));
		table.definition = {
			kind: "create",
			object: "stream",
			database: this.name,
			table: name,
			columns: {
				kind: "columns_definition",
				columns: Array.from(columns, (column) => ({ kind: "column", name: column.name, type: parseTypeNode(column.type.name) })),
			},
			storage: { kind: "storage", engine },
		};
		return table;
	}

	#markOf(name: string): string {
		return `${this.#folder}/${escapeFileName(name)}${this.#suffix}`;
	}

	protected show(name: string): void {
		this.hidden.delete(name);
		this.home.files.remove(this.#markOf(name));
	}

	protected hide(name: string, permanently: boolean): void {
		if (permanently) this.home.files.write(this.#markOf(name), new Uint8Array());
		this.hidden.add(name);
	}

	protected detach(name: string, permanently: boolean): void {
		this.hide(name, permanently);
	}

	readonly changes: DatabaseChanges = {
		hasUuids: false,
		dataPath: () => {
			throw new DbError("NOT_IMPLEMENTED", this.refusal);
		},
		definitionPath: () => "",
		checkName: () => {},
		savedDefinition: (name) => {
			const definition = this.tables.get(name)?.definition;
			if (definition) return definition;
			throw this.missing(name);
		},
		add: () => {
			throw new DbError("NOT_IMPLEMENTED", this.refusal);
		},
		bringBack: (name) => this.show(name),
		detach: (name, permanently) => this.detach(name, permanently),
		remove: (name) => this.hide(name, true),
		rename: () => {
			throw new DbError("NOT_IMPLEMENTED", `${this.engine}: renameTable() is not supported`);
		},
		save: () => {
			throw new DbError("NOT_IMPLEMENTED", `${this.engine}: alterTable() is not supported`);
		},
	};
}
