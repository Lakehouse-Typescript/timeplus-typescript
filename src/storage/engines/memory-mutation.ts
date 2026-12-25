import { concatColumns } from "../../columns/index.ts";
import { Block } from "../../common/block.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { startPlan } from "../../interpreter/run-query.ts";
import { ordinaryMerging } from "../mergetree/merging-rules.ts";
import { MutationPlan, type RowCommand, runningContextFor } from "../mergetree/mutation-plan.ts";
import { PartSchema } from "../mergetree/schema.ts";
import { StorageSettings } from "../mergetree/settings.ts";
import type { Table } from "../table.ts";

/** The blocks of a table after `UPDATE` and `DELETE`. */
export async function mutateBlocks(
	table: Table,
	blocks: readonly Block[],
	commands: readonly RowCommand[],
	context: QueryContext,
): Promise<readonly Block[]> {
	const schema = new PartSchema(table.metadata, new StorageSettings());
	const plan = await MutationPlan.create(commands, { id: table.id, schema, rules: ordinaryMerging, context, partitionId: String });
	const run = await startPlan(await plan.steps(table), runningContextFor(context));
	const made: Block[] = [];
	for await (const { columns, rows } of run) {
		if (rows > 0)
			made.push(
				new Block(
					run.header.map((column, i) => ({ ...column, column: columns[i]!.full() })),
					rows,
				),
			);
	}
	if (plan.writesAll) return made;
	if (made.length === 0) return blocks;
	const all = new Block(
		made[0]!.columns.map((column, i) => ({ ...column, column: concatColumns(made.map(({ columns }) => columns[i]!.column)) })),
	);
	let start = 0;
	return blocks.map((block) => {
		const part = all.slice(start, start + block.rows);
		start += block.rows;
		const kept = block.columns.filter(({ name }) => !part.find(name));
		return new Block([...kept, ...part.columns], block.rows);
	});
}
