import { Block } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { registerStatement } from "../interpreter/execute.ts";
import { nothing } from "../interpreter/statements/common.ts";
import { registerDrop } from "../interpreter/statements/drop-object.ts";
import { registerSystemCommand } from "../interpreter/statements/system.ts";
import { registerStoredObjects } from "../interpreter/stored-objects.ts";
import type { SystemQuery } from "../parser/ast.ts";
import { historyOf, latest } from "../storage/definition-store.ts";
import type { TableId } from "../storage/table.ts";
import { parseType } from "../types/index.ts";
import { type TaskDefinition, taskStatement } from "./definition.ts";
import { checkTask } from "./query.ts";

/** Statements about tasks: queries that the engine runs from time to time. */

function knownDatabase(name: string | undefined, { catalog, currentDatabase }: QueryContext): string {
	if (name !== undefined && !catalog.database(name)) throw new DbError("UNKNOWN_DATABASE", `Database ${name} does not exist`);
	return name ?? currentDatabase;
}

registerStatement("create_task", async (query, context) => {
	const { name, into, orReplace, ifNotExists, schedule, timeout, checkpoint, checkpointNames, sql } = query;
	const { currentDatabase, engine } = context;
	const database = knownDatabase(query.database, context);
	const definition: TaskDefinition = {
		schedule,
		timeout,
		sql,
		...(checkpoint !== undefined && { checkpoint, checkpointNames }),
		...(into && { into: { database: into.database ?? currentDatabase, name: into.table } }),
	};
	await checkTask(definition, context);
	const id = { database, name };
	if (!orReplace && engine.tasks.find(id)) {
		if (ifNotExists) return nothing;
		throw new DbError("RESOURCE_ALREADY_EXISTS", `Task ${name} already exists in ${database}`);
	}
	engine.tasks.put(id, definition, context.currentUser);
	return nothing;
});

registerDrop("task", async ({ database: given, name, ifExists }, context) => {
	const { engine } = context;
	const database = knownDatabase(given, context);
	const task = engine.tasks.find({ database, name });
	if (task) engine.tasks.remove(task);
	else if (!ifExists) throw new DbError("RESOURCE_NOT_FOUND", `Task ${name} was not found in database ${database}`);
});

registerStoredObjects("task", ({ engine }) =>
	engine.tasks.all.map((task) => ({
		name: task.name,
		database: task.database,
		type: task.uuid,
		status: latest(task).definition.isPaused ? 1 : 0,
		history: historyOf(task, (definition) => taskStatement(task, definition)),
	})),
);

function taskId({ database: given, table }: SystemQuery, { catalog, currentDatabase }: QueryContext): TableId {
	const database = given ?? currentDatabase;
	catalog.getDatabase(database);
	return { database, name: table! };
}

for (const isPaused of [true, false]) {
	registerSystemCommand(isPaused ? "PAUSE TASK" : "RESUME TASK", (query, context) => {
		context.engine.tasks.setPaused(taskId(query, context), isPaused, context.currentUser);
	});
}

const time = parseType("datetime64(3)");
const checkpointType = parseType("map(string, string)");
const textType = parseType("string");

registerSystemCommand("EXECUTE TASK", async (query, context) => {
	const { start, end, checkpoint, result } = await context.engine.tasks.execute(taskId(query, context), context);
	const columns = [
		{ name: "start", type: time, value: BigInt(start) },
		{ name: "end", type: time, value: BigInt(end) },
		{ name: "checkpoint", type: checkpointType, value: [...checkpoint] },
		{ name: "result", type: textType, value: result },
	];
	return new Block(
		columns.map(({ name, type, value }) => ({ name, type, column: type.columnOf([value]) })),
		1,
	);
});
