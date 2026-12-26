/** What has to hold for a server that was killed, compared with one that was not. */
import { type Asked, ask, firstLine, look, type View } from "./database-view.ts";
import type { Table } from "./random-tables.ts";

/** Materialized views and the tables they write into have rows twice after a kill. */
export const isView = ({ engine, isFilled }: Table): boolean => engine === "MaterializedView" || isFilled;

/** Tables that lose their rows with every end, or do not say when they have which. */
export const isMade = (sql: string): boolean => !/ENGINE = (Memory|Buffer)/.test(sql);

const HIDDEN = "tables with hidden rows";

/** Looks at a database, and also at what only counts after a kill. */
export async function lookAt(server: Asked, database: string, tables: readonly Table[]): Promise<View> {
	const sql = "SELECT DISTINCT table FROM system.parts WHERE database = '{db}' AND has_lightweight_delete FORMAT TSV";
	const [view, hidden] = await Promise.all([look(server, database, tables), ask(server, sql, database)]);
	return new Map([...view, [HIDDEN, hidden]]);
}

/**
 * The view of a server without what can differ from another one: how often rows are in materialized views, and how many are in parts if
 * `DELETE FROM` has only hidden some until the next merge.
 */
function comparable(view: View, other: View, tables: readonly Table[]): View {
	const hidden = [view, other].flatMap((one) => one.get(HIDDEN)?.split("\n") ?? []);
	const views = new Set([...tables.filter(isView).map(({ name }) => name), ...hidden]);
	const result = new Map(view);
	result.delete(HIDDEN);
	const withoutViews = (name: string): void => {
		const lines = result.get(name)!.split("\n");
		result.set(name, lines.filter((line) => !views.has(line.split("\t")[0]!)).join("\n"));
	};
	for (const name of ["parts", "columns of parts"]) withoutViews(name);
	const [head = "", ...lines] = result.get("tables")!.split("\n");
	const place = head.split("\t").indexOf("total_rows");
	const masked = lines.map((line) => {
		const cells = line.split("\t");
		if (views.has(cells[0]!)) cells[place] = "";
		return cells.join("\t");
	});
	result.set("tables", [head, ...masked].join("\n"));
	for (const { name } of tables.filter(isView)) {
		// They have counts.
		result.delete(`groups of ${name}`);
		for (const kind of ["rows of", "computed columns of"]) {
			const rows = result.get(`${kind} ${name}`);
			if (rows !== undefined) result.set(`${kind} ${name}`, [...new Set(rows.split("\n"))].join("\n"));
		}
	}
	return result;
}

/** Says what is not as it should be. */
export function problemsOf(view: View, wanted: View, tables: readonly Table[]): string[] {
	const here = comparable(view, wanted, tables);
	const found: string[] = [];
	for (const [name, text] of comparable(wanted, view, tables)) {
		const mine = here.get(name) ?? "(nothing)";
		if (mine === text) continue;
		const [left, right] = firstLine(mine, text);
		found.push(`${name}\n      is:        ${left.slice(0, 500)}\n      should be: ${right.slice(0, 500)}`);
	}
	return [...found, ...lostRows(view, wanted, tables)];
}

/** Rows of a materialized view that the killed server has less often than the other one. */
function lostRows(here: View, there: View, tables: readonly Table[]): string[] {
	return tables.filter(isView).flatMap(({ name }) => {
		const mine = countRows(here, name);
		const lost = [...countRows(there, name)].filter(([row, times]) => (mine.get(row) ?? 0) < times);
		return lost.length > 0 ? [`rows of ${name}: ${lost.length} are lost, as ${lost[0]![0]}`] : [];
	});
}

/** How often each row is there. */
function countRows(view: View, name: string): Map<string, number> {
	const counts = new Map<string, number>();
	const text = view.get(`rows of ${name}`) ?? "";
	for (const row of text === "" ? [] : text.split("\n")) counts.set(row, (counts.get(row) ?? 0) + 1);
	return counts;
}

/**
 * An INSERT writes one block after the other, and each of them partition by partition or shard by shard. Other statements put parts into a
 * table and take others away like that. As long as there is no answer the table can have rows of both states, but none that are in both may
 * be missing.
 */
export function isPart(sql: string, tables: readonly Table[], before: View, now: View, after: View): boolean {
	if (/^RENAME STREAM [^,]+,/.test(sql)) {
		// One table after the other gets its new name.
		const rows = (view: View): string =>
			JSON.stringify([...view].flatMap(([key, text]) => (key.startsWith("rows of ") ? [text] : [])).sort());
		return rows(now) === rows(before);
	}
	const [, altered] = /^ALTER STREAM (\w+) .*\b(?:ADD|MODIFY|DROP|RENAME) COLUMN\b.*\b(?:DELETE|UPDATE)\b/.exec(sql) ?? [];
	if (altered !== undefined && now.get(`SHOW CREATE ${altered}`) === before.get(`SHOW CREATE ${altered}`)) {
		// The rows change before the columns do.
		const count = (view: View): number => [...countRows(view, altered).values()].reduce((sum, times) => sum + times, 0);
		return count(now) === count(after);
	}
	const [, replaced] = /^CREATE OR REPLACE (?:MATERIALIZED )?VIEW (\w+)/.exec(sql) ?? [];
	if (replaced !== undefined) {
		// The old view goes before the new one comes.
		const isOther = (key: string): boolean => !/^(tables|columns)$/.test(key) && !key.endsWith(` ${replaced}`);
		return [...before].every(([key, text]) => !isOther(key) || now.get(key) === text);
	}
	// A table that is made with the rows of a query is there before they are.
	const [, inserted] = /^(?:INSERT INTO|CREATE STREAM(?=.* AS SELECT)) (\w+)/.exec(sql) ?? [];
	const [, cleared] = /^(?:TRUNCATE|OPTIMIZE) STREAM (?:IF EXISTS )?(\w+)/.exec(sql) ?? [];
	const [, changed, target] =
		/^ALTER STREAM (\w+) (?=.*(?:DROP|DETACH|DETACHED|REPLACE|MOVE) PARTITION)(?:.* TO TABLE (\w+))?/.exec(sql) ?? [];
	// Each shard is told on its own.
	const [, updated] = /^(?:ALTER STREAM|DELETE FROM) (\w+) .*\b(?:UPDATE|DELETE|WHERE|MATERIALIZE)\b/.exec(sql) ?? [];
	const hasShards = (name: string): boolean => /shards = [2-9]/.test(after.get(`SHOW CREATE ${name}`) ?? "");
	const hasParts = (name: string): boolean => new RegExp(`^${name}\t\\w*MergeTree`, "m").test(after.get("tables")!);
	const names = [cleared, changed, target].filter((name) => name !== undefined);
	if (updated !== undefined && hasShards(updated)) names.push(updated);
	if (!names.every((name) => hasParts(name) || hasShards(name))) return false;
	if (inserted !== undefined) names.push(inserted);
	// A stream removes the files of an index once the definition is saved. They do no harm until the next merge.
	if (names.length === 0 && !/\bDROP INDEX\b/.test(sql)) return false;
	const isBetween = (count: (view: View) => ReadonlyMap<string, number>): boolean => {
		const [old, mine, last] = [count(before), count(now), count(after)];
		return [...new Set([...old.keys(), ...mine.keys(), ...last.keys()])].every((row) => {
			const [first, times, second] = [old.get(row) ?? 0, mine.get(row) ?? 0, last.get(row) ?? 0];
			return times >= Math.min(first, second) && times <= first + second;
		});
	};
	if (!names.every((name) => isBetween((view) => countRows(view, name)))) return false;
	if (target !== undefined) {
		// What has left one table is in the other.
		const inBoth = (view: View): ReadonlyMap<string, number> => {
			const counts = countRows(view, changed!);
			for (const [row, times] of countRows(view, target)) counts.set(row, (counts.get(row) ?? 0) + times);
			return counts;
		};
		if (!isBetween(inBoth)) return false;
	}
	const free = new Set([...names, ...tables.filter(({ engine }) => engine.endsWith("View")).map(({ name }) => name)]);
	// Parts are copied before they are taken away, and detached ones go one after the other.
	const isDetaching = / DETACH(ED)? PARTITION /.test(sql);
	// An ALTER with several commands may have come to only some of the others.
	return [...now].every(([key, text]) => {
		if (/^(tables|parts|columns of parts|mutations)$/.test(key) || key === HIDDEN || free.has(/ of (\w+)$/.exec(key)?.[1] ?? ""))
			return true;
		return text === before.get(key) || text === after.get(key) || (isDetaching && key === "detached parts");
	});
}

/** The part of `Files` that is needed to look for what is left over. */
interface Folders {
	list(path: string): string[];
	isFolder(path: string): boolean;
}

/** Folders and files of tables that no table has, and files that nobody has finished. `uuids` are those of tables and databases. */
export function leftovers(files: Folders, uuids: ReadonlySet<string>): string[] {
	const found: string[] = [];
	const uuid = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/;
	const walk = (folder: string, depth: number): void => {
		for (const name of files.list(folder)) {
			const path = folder === "" ? name : `${folder}/${name}`;
			const [id] = uuid.exec(name) ?? [];
			// A table writes over what is left of its own small files.
			const isUnfinished = /^tmp_|\.sql\.new$/.test(name) || (name.endsWith(".tmp") && !uuid.test(folder));
			if ((id && !uuids.has(id)) || isUnfinished) found.push(path);
			else if (depth < 5 && files.isFolder(path)) walk(path, depth + 1);
		}
	};
	walk("", 0);
	return found.filter((path) => !/^tmp\/|^access\/[-0-9a-f]+\.sql$|^(tasks|alerts)\/[-0-9a-f]+\.json$/.test(path));
}

/** Asks for the uuids that {@link leftovers} needs. */
export const uuidsQuery =
	"SELECT to_string(uuid) FROM system.tables WHERE uuid != to_uuid('00000000-0000-0000-0000-000000000000') " +
	"UNION ALL SELECT to_string(uuid) FROM system.databases FORMAT TSV";

/** Says whether nothing is running any more: mutations are done, or have failed and are tried again and again. */
export function isQuiet(view: View): boolean {
	const lines = view.get("mutations")!.split("\n");
	return !lines.some((line) => {
		const [, , isDone, hasFailed = ""] = line.split("\t");
		return isDone === "0" && /^(0|false)$/.test(hasFailed);
	});
}
