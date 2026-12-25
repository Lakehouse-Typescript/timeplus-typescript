import type { Header, NameAndType } from "../common/block.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { ColumnConst } from "../columns/index.ts";
import { dumpStructure } from "../functions/core/structure.ts";
import { castColumn } from "../interpreter/cast.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { addDefaultDatabase } from "../interpreter/default-database.ts";
import { prepareStatement } from "../interpreter/execute.ts";
import { interpretQuery } from "../interpreter/query.ts";
import { applyWithSubquery } from "../interpreter/rewrite/with.ts";
import { startPlan } from "../interpreter/run-query.ts";
import { sourcesOf } from "../interpreter/sources.ts";
import { TableWriter } from "../interpreter/table-writer.ts";
import type { SelectUnion, Statement } from "../parser/ast.ts";
import { parseStatement } from "../parser/index.ts";
import type { Chunk } from "../processors/chunk.ts";
import { nameOf, type Table, type TableId } from "../storage/table.ts";
import { type Checkpoint, checkpointValue, insertCheckpoint, parseCheckpoint } from "./checkpoint.ts";
import type { TaskDefinition } from "./definition.ts";

/** The query of a task: checks it before the task is made, and runs it. */

function parse(sql: string, { settings }: QueryContext): Statement {
	return parseStatement(sql, { maxSize: settings.number("max_query_size"), maxDepth: settings.number("max_parser_depth") });
}

/** Columns of a query that go into a table, and the ones of the table that take them. */
interface Match {
	readonly from: readonly NameAndType[];
	readonly to: readonly NameAndType[];
	/** Places of the columns in the query. */
	readonly positions: readonly number[];
}

function matchTarget(columns: Header, target: Table): Match {
	const { physical } = target.metadata.columns;
	const from: NameAndType[] = [];
	const to: NameAndType[] = [];
	const positions: number[] = [];
	for (const [i, column] of columns.entries()) {
		const found = physical.find(({ name }) => name === column.name);
		// Streams number their rows themselves.
		if (!found || (found.name === "_tp_sn" && target.features.streaming)) continue;
		from.push(column);
		to.push({ name: found.name, type: found.type });
		positions.push(i);
	}
	if (to.length > 0) return { from, to, positions };
	const list = (header: readonly { readonly name: string }[]): string => header.map(({ name }) => name).join(", ");
	const message = `No matching columns found between select outputs and target stream '${nameOf(target.id)}'`;
	throw new DbError("INCORRECT_QUERY", `${message}, select output: [${list(columns)}], target header: [${list(physical)}]`);
}

const display = (error: unknown): string => `DB::Exception: ${toDbError(error).message}`;

function structureOf(header: Header): string {
	const describe = ({ name, type, constant }: NameAndType): string => {
		return `${name} ${type.name} ${dumpStructure(constant ? new ColumnConst(constant, 0) : type.createColumn(), type)}`;
	};
	return header.map(describe).join(", ");
}

/** Throws unless the values of the query can become those of the table. */
function checkTypes({ from, to }: Match, target: Table, context: QueryContext): void {
	for (const [i, { name, type, constant }] of from.entries()) {
		try {
			castColumn(constant ?? type.createColumn(), type, to[i]!.type, context);
		} catch (error) {
			const message = `Column types are not compatible between select outputs and target stream '${nameOf(target.id)}'`;
			const structures = `select output: [${structureOf(from)}], target header: [${structureOf(to)}]`;
			const reason = `${display(error)}: while converting source column ${name} to destination column ${name}`;
			throw new DbError("BAD_ARGUMENTS", `${message}. ${structures}, error: ${reason}`);
		}
	}
}

function firstCheckpoint({ checkpoint = "" }: TaskDefinition): Checkpoint {
	try {
		return parseCheckpoint(checkpoint);
	} catch (error) {
		const { code, message } = toDbError(error);
		throw new DbError("BAD_ARGUMENTS", `Failed to parse checkpoint initial values: error_code=${code} error_message='${message}'`);
	}
}

/** Throws unless a task can run with its first checkpoint. What the query reads from does not matter if its rows go nowhere. */
export async function checkTask(definition: TaskDefinition, context: QueryContext): Promise<void> {
	const { into } = definition;
	const sql = insertCheckpoint(definition.sql, firstCheckpoint(definition));
	let statement: Statement;
	try {
		statement = parse(sql, context);
	} catch (error) {
		throw new DbError("SYNTAX_ERROR", `Task query is invalid: query='${sql}' error='${display(error)}'`);
	}
	if (statement.kind !== "union") throw new DbError("BAD_ARGUMENTS", "Task query must be a SELECT query");
	if (!into) return;
	const target = context.catalog.find(into);
	if (!target) throw new DbError("UNKNOWN_STREAM", `Target stream ${into.database}.${into.name} does not exist`);
	const inner = context.child();
	prepareStatement(statement, inner);
	const { header } = await interpretQuery(statement, inner);
	checkTypes(matchTarget(header, target), target, inner);
}

function parseSelect(sql: string, context: QueryContext): SelectUnion {
	const statement = parse(sql, context);
	if (statement.kind !== "union") throw new DbError("BAD_ARGUMENTS", "Only support to execute SELECT query");
	return statement;
}

/** The tables that a task reads from. Tasks run in the database `default`. */
export function taskSources(definition: TaskDefinition, context: QueryContext): TableId[] {
	const select = parseSelect(insertCheckpoint(definition.sql, firstCheckpoint(definition)), context);
	for (const query of select.queries) if (query.kind === "select") applyWithSubquery(query);
	return sourcesOf(addDefaultDatabase(select, "default", context));
}

/** Runs the query of a task. The values for the next checkpoint go into `next`, and are there also if the query is stopped. */
export async function runTask(
	{ sql, into, checkpointNames = [] }: TaskDefinition,
	checkpoint: Checkpoint,
	next: Map<string, string>,
	context: QueryContext,
): Promise<void> {
	context.text = insertCheckpoint(sql, checkpoint);
	const select = parseSelect(context.text, context);
	prepareStatement(select, context);
	const interpreter = await interpretQuery(select, context);
	const { streaming } = interpreter.facts;
	const run = await startPlan(await interpreter.plan(), context);
	let writer: TableWriter | undefined;
	try {
		let header: Header = run.header;
		let positions: readonly number[] = header.map((_, i) => i);
		if (into) {
			const target = context.catalog.get(into);
			({ to: header, positions } = matchTarget(run.header, target));
			const columns = header.map(({ name }) => name);
			context.insertTable = { id: target.id, columns };
			context.engine.access?.checkInsert(target, columns, context);
			writer = await TableWriter.open(target, header, context, { streaming });
			run.follow({ idle: () => writer!.idle() });
		}
		const convert = (chunk: Chunk): Chunk => {
			const columns = positions.map((from, i) => {
				const { name, type } = run.header[from]!;
				try {
					return castColumn(chunk.columns[from]!.full(), type, header[i]!.type, context);
				} catch (error) {
					throw toDbError(error).addMessage(`while converting source column ${name} to destination column ${name}`);
				}
			});
			return chunk.with(columns);
		};
		let isFirst = true;
		for await (const given of run) {
			if (given.rows === 0) continue;
			const chunk = convert(given);
			if (isFirst) {
				isFirst = false;
				for (const [i, { name, type }] of header.entries()) {
					if (checkpointNames.includes(name)) next.set(name, checkpointValue(chunk.columns[i]!.get(chunk.rows - 1), type));
				}
			}
			await writer?.write(chunk);
		}
		context.checkCancelled();
	} catch (error) {
		// A query without an end is always stopped at some time, and what it has found until then counts.
		if (streaming && context.cancelled) await writer?.finish();
		else writer?.abort(error);
		throw error;
	} finally {
		run.close();
	}
	await writer?.finish();
}
