import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { type AlterCommand, formatNode, parseStatement } from "../../parser/index.ts";
import { formatCommands } from "../mergetree/mutation-queue.ts";
import type { MergeTreeTable } from "../mergetree/table.ts";
import { controlHeaders, encodeRecord, type LogRecord, type Operation, operations } from "../nativelog/record.ts";
import type { MutationCommand, OptimizeRequest, PartitionCommand, TableId } from "../table.ts";
import type { BegunCommand } from "./sequences.ts";

/**
 * Statements that change rows go through the log like rows do, so that each shard carries them out after the rows that were there
 * before, and before those that come later.
 */

type Command = Exclude<Operation, typeof operations.insert>;

function encodeCommand(operation: Command, ...values: readonly unknown[]): Uint8Array {
	const cells = [1, 0n, ...values];
	const columns = controlHeaders[operation].map(({ name, type }, i) => ({ name, type, column: type.columnOf([cells[i]] as never) }));
	return encodeRecord({ operation, idempotentKey: "", schemaVersion: 1, block: new Block(columns, 1) });
}

const alterText = ({ database, name }: TableId, command: AlterCommand): string =>
	formatNode({ kind: "alter", object: "stream", database, table: name, commands: [command] }, { multiline: true });

export const truncateRecord = ({ database, name }: TableId): Uint8Array =>
	encodeCommand(operations.truncate, formatNode({ kind: "drop", action: "truncate", object: "stream", database, table: name }));

/** A record for an `ALTER` that changes rows or indexes. */
export function alterRecord(id: TableId, command: AlterCommand): Uint8Array {
	switch (command.kind) {
		case "drop_partition":
			return encodeCommand(operations.alterPartition, alterText(id, command));
		case "update":
			return encodeCommand(operations.deleteRows, alterText(id, command));
		case "materialize_index":
			return encodeCommand(operations.rebuildIndex, alterText(id, command));
		case "drop_index":
		case "clear_index":
			return encodeCommand(operations.dropIndex, alterText(id, command));
		default:
			throw new DbError("NOT_IMPLEMENTED", `Alter of type '${command.kind.toUpperCase()}' is not supported by storage Stream`);
	}
}

export function optimizeRecord({ database, name }: TableId, request: OptimizeRequest): Uint8Array {
	const { partition, final, deduplicate, deduplicateBy } = request;
	const text = formatNode({
		kind: "optimize",
		database,
		table: name,
		...(partition && { partition }),
		...(final && { final }),
		...(deduplicate && { deduplicate }),
		...(deduplicateBy.length > 0 && { deduplicateBy: deduplicateBy.map((column) => ({ kind: "identifier" as const, parts: [column] })) }),
	});
	return encodeCommand(operations.optimize, text, final ? 1 : 0, deduplicate ? 1 : 0, deduplicateBy);
}

function alterOf(text: string): AlterCommand {
	const statement = parseStatement(text);
	if (statement.kind === "alter" && statement.commands[0]) return statement.commands[0];
	throw new DbError("SYNTAX_ERROR", "Failed to parse ALTER query or empty command list");
}

/** A record that is carried out, and what is known if the server ended in the middle of it. */
interface CommandPlace {
	readonly sn: number;
	readonly begun: BegunCommand;
}

async function mutateOnce(
	storage: MergeTreeTable,
	command: MutationCommand,
	context: QueryContext,
	{ sn, begun }: CommandPlace,
): Promise<void> {
	const { store, mutations, maintenance } = storage;
	const before = begun.lastBlockBefore(sn);
	if (before !== undefined) {
		const text = formatCommands([command]);
		const found = mutations.list.find(({ version, commands }) => version > before && formatCommands(commands) === text);
		if (found) return maintenance.waitForMutation(found.version, context);
	}
	begun.save(sn, store.lastBlock);
	await storage.mutate([command], context);
}

/** Carries out what a record says. It is done when all rows are as they should be. */
export async function runCommand(
	storage: MergeTreeTable,
	{ operation, block }: LogRecord,
	context: QueryContext,
	place: CommandPlace,
): Promise<void> {
	const text = block.columns[2]!.column.get(0) as string;
	switch (operation) {
		case operations.truncate:
			return storage.truncate();
		case operations.alterPartition:
			// Streams have no way to attach a partition again, so that `DETACH` keeps nothing of it.
			await storage.alterPartitions([{ ...(alterOf(text) as PartitionCommand & { kind: "drop_partition" }), detach: false }], context);
			return;
		case operations.deleteRows:
		case operations.rebuildIndex:
		case operations.dropIndex:
			return mutateOnce(storage, alterOf(text) as MutationCommand, context, place);
		case operations.optimize: {
			const statement = text === "" ? undefined : parseStatement(text);
			const [final, deduplicate, columns] = block.columns.slice(3).map(({ column }) => column.get(0));
			const request: OptimizeRequest = {
				partition: statement?.kind === "optimize" ? statement.partition : undefined,
				final: final === 1,
				deduplicate: deduplicate === 1,
				deduplicateBy: (columns as readonly string[]).map(String),
			};
			await storage.optimize(request, context);
			return;
		}
		default:
			throw new DbError("NOT_IMPLEMENTED", `${operation} is not supported by Stream`);
	}
}
