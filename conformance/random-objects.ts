/** Random statements for what works on tables: views that fill other tables, count or join, tasks, alerts, and a user with few rights. */
import type { Random } from "./random-queries.ts";
import { DATABASE, isPlainName, type Table, type TableColumn } from "./random-tables.ts";

/** Stands before a statement of the user of the database, who has only the rights that somebody has given. */
export const AS_USER = "{user} ";

/** Views whose rows depend on when they are asked: how often counts come is up to the server, but the last ones are certain. */
export const isCounting = (name: string): boolean => /^w\d+$/.test(name);

export interface ObjectOptions {
	/** Joins with a table have to give the same after the server was killed, and Proton has no Python on every machine. */
	readonly isKilled: boolean;
}

/** What the maker of statements for tables can do for this one. */
export interface Tools {
	name(prefix: string): string;
	number(columns: readonly TableColumn[]): string;
	condition(columns: readonly TableColumn[]): string;
	/** An INSERT into a table with rows for the columns that need them. */
	insertInto(table: Table): string;
}

const quoted = (name: string): string => (/^[A-Za-z_]\w*$/.test(name) ? name : `\`${name}\``);
const isOwn = ({ name }: TableColumn): boolean => !name.startsWith("_tp_");
/** Columns with values that are in the rows, or can be. */
const stored = ({ columns }: Table): readonly TableColumn[] => columns.filter((column) => isOwn(column) && column.kind !== "ALIAS");
const isNumber = ({ type }: TableColumn): boolean => /^u?int(8|16|32|64)$/.test(type);
const isPlain = ({ mode }: Table): boolean => mode === "" || mode === "append";

export class ObjectMaker {
	readonly #random: Random;
	readonly #tools: Tools;
	readonly #options: ObjectOptions;
	readonly #tasks: string[] = [];
	readonly #alerts: string[] = [];
	#hasUser = false;

	constructor(random: Random, tools: Tools, options: ObjectOptions) {
		this.#random = random;
		this.#tools = tools;
		this.#options = options;
	}

	/** Statements that belong together, or none if the tables are not right for them. */
	make(tables: readonly Table[]): string[] {
		const random = this.#random;
		const streams = tables.filter(({ engine }) => engine === "Stream");
		const views = tables.filter(({ engine }) => engine === "MaterializedView");
		const makers: readonly (() => string[])[] = [
			() => this.#filling(streams),
			() => this.#filling(streams),
			() => this.#counting(streams),
			() => this.#counting(streams),
			() => this.#joining(streams),
			() => this.#pausing(views),
			() => this.#pausing(views),
			() => this.#task(tables),
			() => this.#task(tables),
			() => this.#user(tables),
			() => this.#user(tables),
			() => (this.#options.isKilled ? this.#alert(streams) : this.#enriching(streams)),
		];
		return random.pick(makers)();
	}

	/**
	 * A table of its own for what comes from another one. Proton writes the rows of a view into a table that is no stream when it
	 * has a million of them.
	 */
	#destination(source: Table, columns: readonly TableColumn[], isOfView: boolean): { name: string; sql: string } {
		const name = this.#tools.name("t");
		const list = columns.map((column) => `${quoted(column.name)} ${column.type}`).join(", ");
		const plain = isOfView && !this.#options.isKilled ? "" : " ENGINE = MergeTree ORDER BY tuple_cast()";
		const engine = this.#random.pick([plain, "", "", " SETTINGS shards = 2"]);
		const isSame = source.mode === "" && this.#random.once(3);
		return { name, sql: isSame ? `CREATE STREAM ${name} AS ${source.name}` : `CREATE STREAM ${name} (${list})${engine}` };
	}

	#where(table: Table): string {
		return this.#random.once(3) ? ` WHERE ${this.#tools.condition(stored(table))}` : "";
	}

	/** Rows that come after a statement show whether it works. */
	#withRows(statements: readonly string[], ...tables: readonly Table[]): string[] {
		return [...statements, ...tables.filter(() => !this.#random.once(3)).map((table) => this.#tools.insertInto(table))];
	}

	/** A view that writes into another table. */
	#filling(streams: readonly Table[]): string[] {
		const random = this.#random;
		if (streams.length === 0) return [];
		const source = random.pick(streams);
		const columns = stored(source).filter(() => !random.once(4));
		if (columns.length === 0) return [];
		const { name, sql } = this.#destination(source, columns, true);
		const list = columns.map((column) => quoted(column.name)).join(", ");
		const start = `CREATE ${random.once(4) ? "SCHEDULED " : ""}MATERIALIZED VIEW ${this.#tools.name("v")} INTO ${name}`;
		return this.#withRows([sql, `${start} AS SELECT ${list} FROM ${source.name}${this.#where(source)}`], source);
	}

	/** A view with states. Where rows can go away again the last count is not the highest one. */
	#counting(streams: readonly Table[]): string[] {
		const random = this.#random;
		const sources = streams.filter(isPlain);
		if (sources.length === 0) return [];
		const source = random.pick(sources);
		const columns = stored(source);
		if (columns.length === 0) return [];
		const list = `${this.#tools.number(columns)} AS g, count() AS n, max(to_int64(${this.#tools.number(columns)})) AS m`;
		const view = `CREATE MATERIALIZED VIEW ${this.#tools.name("w")} AS SELECT ${list} FROM ${source.name}${this.#where(source)} GROUP BY g`;
		return this.#withRows([view], source, source);
	}

	#pair(left: readonly Table[], right: readonly Table[]): { left: Table; right: Table; on: string; list: string } | undefined {
		const random = this.#random;
		if (left.length === 0 || right.length === 0) return undefined;
		const [one, other] = [random.pick(left), random.pick(right)];
		const keys = stored(one).flatMap((a) =>
			stored(other)
				.filter((b) => b.type === a.type && !/^(array|map|tuple|nullable|float|low_cardinality\(nullable)/.test(a.type))
				.map((b) => [a, b] as const),
		);
		const own = keys.filter(([, b]) => !other.primaryKey || other.primaryKey === b.name);
		if (own.length === 0) return undefined;
		const [a, b] = random.pick(own);
		const list = `a.${quoted(a.name)} AS x, a.${quoted(random.pick(stored(one)).name)} AS y, b.${quoted(random.pick(stored(other)).name)} AS z`;
		return { left: one, right: other, on: `a.${quoted(a.name)} = b.${quoted(b.name)}`, list };
	}

	/** Rows of two streams that came at nearly the same time find each other, whichever is first. */
	#joining(streams: readonly Table[]): string[] {
		const plain = streams.filter(isPlain);
		const pair = this.#pair(plain, plain);
		if (!pair) return [];
		const { left, right, on, list } = pair;
		const from = `${left.name} AS a JOIN ${right.name} AS b ON ${on} AND date_diff_within(2m)`;
		return this.#withRows([`CREATE MATERIALIZED VIEW ${this.#tools.name("j")} AS SELECT ${list} FROM ${from}`], left, right);
	}

	/** Rows get what the other table has at that moment. */
	#enriching(streams: readonly Table[]): string[] {
		const random = this.#random;
		const plain = streams.filter(isPlain);
		const keyed = streams.filter(({ mode }) => mode === "versioned_kv");
		const isKeyed = keyed.length > 0 && random.once(2);
		const pair = this.#pair(plain, isKeyed ? keyed : streams);
		if (!pair) return [];
		const { left, right, on, list } = pair;
		const table = isKeyed ? right.name : `table(${right.name})`;
		const from = `${left.name} AS a ${random.pick(["JOIN", "LEFT JOIN"])} ${table} AS b ON ${on}`;
		return this.#withRows([`CREATE MATERIALIZED VIEW ${this.#tools.name("j")} AS SELECT ${list} FROM ${from}`], left);
	}

	#pausing(views: readonly Table[]): string[] {
		const random = this.#random;
		if (views.length === 0) return [];
		const { name } = random.pick(views);
		return [`SYSTEM ${random.pick(["PAUSE", "RESUME", "RESUME"])} MATERIALIZED VIEW ${name}`];
	}

	#task(tables: readonly Table[]): string[] {
		const random = this.#random;
		if (this.#tasks.length > 0 && !random.once(4)) {
			const command = random.pick(["SYSTEM EXECUTE TASK", "SYSTEM EXECUTE TASK", "SYSTEM PAUSE TASK", "SYSTEM RESUME TASK", "DROP TASK"]);
			return [`${command} ${random.pick(this.#tasks)}`];
		}
		const sources = tables.filter((table) => /Stream|MergeTree/.test(table.engine) && stored(table).length > 0);
		if (sources.length === 0) return [];
		const source = random.pick(sources);
		const columns = stored(source).filter(() => !random.once(4));
		if (columns.length === 0) return [];
		const isNew = this.#tasks.length === 0 || random.once(2);
		const name = isNew ? this.#tools.name("task") : random.pick(this.#tasks);
		if (isNew) this.#tasks.push(name);
		const { name: destination, sql } = this.#destination(source, columns, false);
		const from = source.engine === "Stream" ? `table(${DATABASE}.${source.name})` : `${DATABASE}.${source.name}`;
		const list = columns.map((column) => quoted(column.name)).join(", ");
		// Its time comes once in a long while, so that only the statement runs it.
		const start = `CREATE ${isNew ? "" : "OR REPLACE "}TASK ${name} SCHEDULE 20h TIMEOUT 10s INTO ${DATABASE}.${destination}`;
		return [sql, `${start} AS SELECT ${list} FROM ${from}${this.#where(source)}`, `SYSTEM EXECUTE TASK ${name}`];
	}

	#alert(streams: readonly Table[]): string[] {
		const random = this.#random;
		if (this.#alerts.length > 0 && random.once(2)) return [`DROP ALERT ${random.pick(this.#alerts)}`];
		const sources = streams.flatMap((table) => stored(table).flatMap((column) => (isNumber(column) ? [{ table, column }] : [])));
		if (sources.length === 0) return [];
		const { table, column } = random.pick(sources);
		const name = this.#tools.name("alert");
		this.#alerts.push(name);
		const python = `${DATABASE}_${this.#tools.name("p")}`;
		const batch = "BATCH 3 EVENTS WITH TIMEOUT 2s LIMIT 5 ALERTS PER 10s";
		return [
			`CREATE FUNCTION ${python}(x ${column.type}) RETURNS ${column.type} LANGUAGE PYTHON AS $$\ndef ${python}(x):\n    return x\n$$`,
			`CREATE ALERT ${name} ${batch} CALL ${python} AS SELECT ${quoted(column.name)} AS x FROM ${table.name}`,
		];
	}

	/** Rights, policies, and statements of the one who has them. */
	#user(tables: readonly Table[]): string[] {
		const random = this.#random;
		const user = `${DATABASE}_u`;
		const readable = tables.filter((table) => stored(table).length > 0);
		if (readable.length === 0) return [];
		const table = random.pick(readable);
		const columns = stored(table);
		const { name } = table;
		const statements: string[] = [];
		if (!this.#hasUser) statements.push(`CREATE USER IF NOT EXISTS ${user}`);
		this.#hasUser = true;
		if (random.once(2)) statements.push(`GRANT SELECT ON ${name} TO ${user}`);
		if (random.once(3)) statements.push(`GRANT SELECT(${quoted(random.pick(columns).name)}) ON ${name} TO ${user}`);
		if (random.once(3)) statements.push(`GRANT INSERT, ALTER UPDATE, ALTER DELETE ON ${name} TO ${user}`);
		if (random.once(3)) statements.push(`GRANT CREATE VIEW, DROP VIEW ON ${DATABASE}.* TO ${user}`);
		if (random.once(2)) {
			const policy = `CREATE ROW POLICY OR REPLACE ${this.#tools.name("y")} ON ${name}`;
			statements.push(
				`${policy} USING ${this.#tools.condition(columns.filter(isPlainName))}${random.once(3) ? " AS RESTRICTIVE" : ""} TO ${user}`,
			);
		}
		const from = /Stream|View/.test(table.engine) ? `table(${name})` : name;
		const some = columns.filter(() => !random.once(2)).map((column) => quoted(column.name));
		const own = random.pick([
			`SELECT ${some.join(", ") || "count()"} FROM ${from} WHERE ${this.#tools.condition(columns)}`,
			`SELECT count(), ${this.#tools.number(columns)} AS g FROM ${from} GROUP BY g`,
			this.#tools.insertInto(table),
			`ALTER STREAM ${name} DELETE WHERE ${this.#tools.condition(columns)}`,
			`ALTER STREAM ${name} UPDATE ${quoted(random.pick(columns).name)} = ${quoted(random.pick(columns).name)} WHERE ${this.#tools.condition(columns)}`,
			`CREATE VIEW ${this.#tools.name("v")} AS SELECT ${some.join(", ") || "1 AS one"} FROM ${from}`,
			`CREATE MATERIALIZED VIEW ${this.#tools.name("v")} AS SELECT ${some.join(", ") || "1 AS one"} FROM ${name}`,
			`DROP STREAM ${name}`,
			`SHOW CREATE ${name}`,
			`TRUNCATE STREAM ${name}`,
		]);
		return [...statements, AS_USER + own];
	}
}
