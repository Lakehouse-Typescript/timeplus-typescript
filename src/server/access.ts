import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { AccessControl, QueryContext, Session } from "../interpreter/context.ts";
import { type AlterCommand, formatNode, type Statement } from "../parser/index.ts";
import type { Table, TableId } from "../storage/table.ts";
import type { User, Users } from "./users.ts";

/** What users of a users file may do: use the databases that they are allowed, and change nothing in readonly mode. */

/** Everybody may read these. */
const openDatabases = new Set(["system", "INFORMATION_SCHEMA", "information_schema"]);

/** What a statement needs. */
interface Need {
	/** The name of the right, for example `CREATE TABLE`. */
	readonly right: string;
	/** Absent if the right is for the whole server. */
	readonly database?: string;
	readonly table?: string;
	readonly writes: boolean;
}

const alterRights: Readonly<Partial<Record<AlterCommand["kind"], string>>> = {
	add_column: "ALTER ADD COLUMN",
	modify_column: "ALTER MODIFY COLUMN",
	drop_column: "ALTER DROP COLUMN",
	clear_column: "ALTER CLEAR COLUMN",
	rename_column: "ALTER RENAME COLUMN",
	comment_column: "ALTER COMMENT COLUMN",
	materialize_column: "ALTER MATERIALIZE COLUMN",
	add_index: "ALTER ADD INDEX",
	drop_index: "ALTER DROP INDEX",
	clear_index: "ALTER CLEAR INDEX",
	materialize_index: "ALTER MATERIALIZE INDEX",
	add_constraint: "ALTER ADD CONSTRAINT",
	drop_constraint: "ALTER DROP CONSTRAINT",
	delete: "ALTER DELETE",
	update: "ALTER UPDATE",
	modify_ttl: "ALTER TTL",
	materialize_ttl: "ALTER MATERIALIZE TTL",
	modify_setting: "ALTER SETTINGS",
	reset_setting: "ALTER SETTINGS",
	modify_order_by: "ALTER ORDER BY",
	modify_sample_by: "ALTER SAMPLE BY",
	modify_query: "ALTER VIEW MODIFY QUERY",
};

/** The columns that an ALTER names, as rights have them behind their name. */
function alterRight(command: AlterCommand): string {
	const right = alterRights[command.kind] ?? "ALTER TABLE";
	if (command.kind === "add_column" || command.kind === "modify_column") return `${right}(${command.column.name})`;
	if (/_column$/.test(command.kind) && "name" in command) return `${right}(${formatNode(command.name as never)})`;
	return right;
}

const isView = (object: string): boolean => object === "view" || object.endsWith("_view");

function needsOf(statement: Statement, context: QueryContext): Need[] {
	const { currentDatabase } = context;
	const on = (target: { database?: string; table?: string }) => ({
		database: target.database ?? currentDatabase,
		...(target.table !== undefined && { table: target.table }),
	});
	switch (statement.kind) {
		case "create":
			if (statement.temporary) return [];
			if (statement.object === "database") return [{ right: "CREATE DATABASE", database: statement.database ?? "", writes: true }];
			return [{ right: isView(statement.object) ? "CREATE VIEW" : "CREATE TABLE", ...on(statement), writes: true }];
		case "drop": {
			if (statement.temporary) return [];
			if (statement.object === "database") return [{ right: "DROP DATABASE", database: statement.database ?? "", writes: true }];
			// A stream that is not there is told before anything else.
			if (!exists(statement, context)) return [];
			if (statement.action === "truncate") return [{ right: "TRUNCATE", ...on(statement), writes: true }];
			return [{ right: statement.object === "view" ? "DROP VIEW" : "DROP TABLE", ...on(statement), writes: true }];
		}
		case "alter":
			return statement.commands.map((command) => ({ right: alterRight(command), ...on(statement), writes: true }));
		case "rename":
			return statement.elements.flatMap(({ from, to }) => [
				{ right: "SELECT, DROP TABLE", ...on(from), writes: true },
				{ right: "CREATE TABLE, INSERT", ...on(to), writes: true },
			]);
		case "optimize":
			return [{ right: "OPTIMIZE", ...on(statement), writes: true }];
		case "delete":
			return [{ right: "ALTER DELETE", ...on(statement), writes: true }];
		case "insert": {
			if (statement.tableFunction || !exists(statement, context)) return [];
			const columns = statement.columns?.map((column) => formatNode(column)).join(", ");
			return [{ right: columns ? `INSERT(${columns})` : "INSERT", ...on(statement), writes: true }];
		}
		case "describe":
			return statement.table?.table ? [{ right: "SHOW COLUMNS", ...on(tableOf(statement.table.table.parts)), writes: false }] : [];
		case "show_create":
		case "exists": {
			if (statement.temporary) return [];
			if (statement.object === "database") return [{ right: "SHOW DATABASES", database: statement.database ?? "", writes: false }];
			return [{ right: statement.kind === "exists" ? "SHOW TABLES" : "SHOW COLUMNS", ...on(statement), writes: false }];
		}
		case "use":
			return [{ right: "SHOW DATABASES", database: statement.database, writes: false }];
		case "system":
			return [{ right: `SYSTEM ${statement.command}`, writes: true }];
		default:
			return [];
	}
}

const tableOf = (parts: readonly string[]): { database?: string; table: string } =>
	parts.length > 1 ? { database: parts[0]!, table: parts[1]! } : { table: parts[0]! };

function exists({ database, table }: { database?: string; table?: string }, { catalog, currentDatabase }: QueryContext): boolean {
	return table !== undefined && catalog.find({ database: database ?? currentDatabase, name: table }) !== undefined;
}

export class UserAccess implements AccessControl {
	readonly #users: Users;
	/** Sessions that end with their query, so that nothing can be kept in them. */
	readonly #passing: WeakSet<Session>;

	constructor(users: Users, passing: WeakSet<Session>) {
		this.#users = users;
		this.#passing = passing;
	}

	#user({ session, internal }: QueryContext): User | undefined {
		return internal ? undefined : this.#users.get(session.user);
	}

	#refuse(user: User, grant: string): never {
		throw new DbError("ACCESS_DENIED", `${user.name}: Not enough privileges. To execute this query it's necessary to have grant ${grant}`);
	}

	checkStatement(statement: Statement, context: QueryContext): void {
		const user = this.#user(context);
		const { session, settings } = context;
		const isKept = statement.kind === "set" || statement.kind === "use" || (statement.kind === "create" && statement.temporary);
		if (statement.kind === "set") {
			for (const { name, value, isDefault } of statement.changes) {
				if (!isDefault && settings.number("readonly") === 1) this.checkSetting(settings, name, "value" in value ? String(value.value) : "");
			}
		}
		const needs = needsOf(statement, context);
		if (user) this.#checkNeeds(user, needs);
		if (isKept && this.#passing.has(session)) {
			throw new DbError("THERE_IS_NO_SESSION", "There is no session or session context has expired");
		}
		if (settings.number("readonly") > 0 && needs.some(({ writes }) => writes)) {
			const { httpMethod } = session.client;
			const hint =
				httpMethod === "get"
					? ". For queries over HTTP, method GET implies readonly. You should use method POST for modifying queries"
					: "";
			throw new DbError("READONLY", `${session.user}: Cannot execute query in readonly mode${hint}`);
		}
	}

	#checkNeeds(user: User, needs: readonly Need[]): void {
		const { databases } = user;
		if (!databases) return;
		for (const { right, database, table } of needs) {
			if (database === undefined || databases.has(database) || (openDatabases.has(database) && right.startsWith("SHOW"))) continue;
			this.#refuse(user, `${right} ON ${database}.${table ?? "*"}`);
		}
	}

	checkSetting(settings: Settings, name: string, value: string): void {
		const level = settings.number("readonly");
		if (level === 0 || !settings.has(name)) return;
		const changed = settings.clone();
		changed.set(name, value);
		if (changed.string(name) === settings.string(name)) return;
		if (level === 1 || name === "readonly") throw new DbError("READONLY", `Cannot modify '${name}' setting in readonly mode`);
	}

	checkSelect({ id }: Table, columns: readonly string[], context: QueryContext): void {
		const user = this.#user(context);
		if (!user) return;
		if (!user.managesAccess && id.database === "system" && accessTables.has(id.name))
			this.#refuse(user, `${accessTables.get(id.name)} ON *.*`);
		if (!user.databases || id.database === "" || user.databases.has(id.database) || openDatabases.has(id.database)) return;
		this.#refuse(
			user,
			columns.length === 0
				? `SELECT for at least one column on ${id.database}.${id.name}`
				: `SELECT(${columns.join(", ")}) ON ${id.database}.${id.name}`,
		);
	}

	rowFilter(_id: TableId, _context: QueryContext): undefined {
		return undefined;
	}
}

/** Tables about users and rights, and the right that reading them takes. */
const accessTables: ReadonlyMap<string, string> = new Map([
	["users", "SHOW USERS"],
	["roles", "SHOW ROLES"],
	["row_policies", "SHOW ROW POLICIES"],
	["settings_profiles", "SHOW SETTINGS PROFILES"],
	["quotas", "SHOW QUOTAS"],
]);
