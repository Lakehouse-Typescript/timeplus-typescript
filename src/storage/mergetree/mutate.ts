import { Block, type Header, type NameAndType } from "../../common/block.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { defaultOptions } from "../../interpreter/query.ts";
import { startPlan } from "../../interpreter/run-query.ts";
import { SelectInterpreter } from "../../interpreter/select.ts";
import { call } from "../../interpreter/tree.ts";
import type { AlterCommand, Expression, Partition } from "../../parser/index.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { type DataType, isNullable, isVariant } from "../../types/index.ts";
import { escapeFileName } from "../file-name.ts";
import type { TableId } from "../table.ts";
import { addComputed } from "./blocks.ts";
import { Checksums, filesWithoutChecksum } from "./checksums.ts";
import { indexFileName, type SkipIndex } from "./indexes/index.ts";
import { markExtension } from "./marks.ts";
import { codecForPart, syncsMerged } from "./merge-task.ts";
import type { MergingRules } from "./merging-rules.ts";
import { MinMaxIndex } from "./minmax.ts";
import { conditionOf, contextFor, MutationPlan, nameOf, type RowCommand, runningContextFor } from "./mutation-plan.ts";
import { DataPart, fileOfStream, filesOfColumn } from "./part.ts";
import type { PartProgress } from "./part-log.ts";
import type { PartName } from "./part-name.ts";
import { finishPart, type PartEnding, PartOutput, type PartOutputOptions } from "./part-output.ts";
import { bytesOf } from "./part-stream.ts";
import { PartTable } from "./part-table.ts";
import type { PartSchema } from "./schema.ts";
import { ColumnSparsity, PartSparsity, supportsSparse } from "./sparse.ts";
import { hasDynamicStreams, hashedName, streamFileName } from "./streams.ts";
import { TtlTransform } from "./ttl.ts";
import { ROW_EXISTS } from "./virtuals.ts";

export interface MutationRequest {
	/** The table, as queries name it. */
	readonly id: TableId;
	readonly source: DataPart;
	/** Name of the new part, and the folder in which it is written. */
	readonly name: PartName;
	readonly path: string;
	readonly commands: readonly AlterCommand[];
	/** New names of columns, with those that they have in the part. */
	readonly renames: ReadonlyMap<string, string>;
	readonly schema: PartSchema;
	readonly rules: MergingRules;
	readonly context: QueryContext;
	readonly partitionId: (partition: Partition) => string;
	/** Seconds since 1970. */
	readonly time: number;
	readonly uuid?: string | undefined;
	readonly progress: PartProgress;
	/** Called now and then. Gives the thread away, and throws if the mutation has to stop. */
	readonly pause: () => void | Promise<void>;
}

/** What is done with files instead of rows. */
type FileCommand =
	| { readonly kind: "drop_index" | "drop_column" | "read_column"; readonly name: string }
	| { readonly kind: "rename_column"; readonly name: string; readonly to: string };

/** The column that a command is about. */
function columnOf(command: AlterCommand): string | undefined {
	switch (command.kind) {
		case "modify_column":
			return command.column.name;
		case "drop_column":
		case "clear_column":
		case "rename_column":
		case "materialize_column":
			return nameOf(command.name);
		default:
			return undefined;
	}
}

/** Reading gives the right values although they are stored with the old type. */
function needsNoRewrite(source: DataPart, command: AlterCommand, type: DataType | undefined): boolean {
	if (command.kind !== "modify_column" || !type) return false;
	const name = command.column.name;
	const own = source.column(name);
	if (!own) return false;
	if (isNullable(type)) return own.type.equals(type.nested) && !source.content.sparsity.get(name)?.isSpecial;
	if (!isVariant(type) || !isVariant(own.type)) return false;
	const names = new Set(type.variants.map((variant) => variant.name));
	return own.type.variants.every((variant) => names.has(variant.name));
}

/** Commands that change this part. */
function commandsForPart({ source, commands, schema, partitionId }: MutationRequest): AlterCommand[] {
	const { columns } = schema.metadata;
	return commands.filter((command) => {
		const partition = "partition" in command ? (command.partition as Partition | undefined) : undefined;
		if (partition && partitionId(partition) !== source.name.partition) return false;
		return !needsNoRewrite(source, command, columns.get(columnOf(command) ?? "")?.type);
	});
}

/** False if no row meets the conditions of the commands. */
async function touchesRows(request: MutationRequest, commands: readonly AlterCommand[], table: PartTable): Promise<boolean> {
	if (commands.length === 0) return false;
	const conditions: Expression[] = [];
	for (const command of commands) {
		if (command.kind !== "delete" && command.kind !== "update") return true;
		conditions.push(conditionOf(command, request.partitionId)!);
	}
	const context = contextFor(request.context, false);
	const where = conditions.length > 1 ? call("or", ...conditions) : conditions[0]!;
	const options = { ...defaultOptions, ignoreLimits: true, limitSettingsDone: true };
	const count = await SelectInterpreter.create({ kind: "select", select: [call("count")], where }, context, options, { table });
	const run = await startPlan(await count.plan(), runningContextFor(request.context, false));
	let found = false;
	for await (const chunk of run) if (chunk.rows > 0) found ||= Number(chunk.columns[0]!.get(0)) > 0;
	return found;
}

/** Decides which commands compute rows, and which only drop or rename files. */
function splitCommands(
	{ source, schema, renames }: MutationRequest,
	commands: readonly AlterCommand[],
	rewritesAll: boolean,
): { rows: RowCommand[]; files: FileCommand[] } {
	const rows: RowCommand[] = [];
	const files: FileCommand[] = [];
	/** Columns that commands take care of, by the names in the table, and dropped ones by their names in the part. */
	const changed = new Set<string>();
	const dropped = new Set<string>();
	for (const command of commands) {
		const name = columnOf(command);
		switch (command.kind) {
			case "delete":
			case "update":
			case "materialize_index":
			case "materialize_ttl":
			case "materialize_column":
				rows.push(command);
				if (command.kind === "update") for (const { column } of command.assignments) changed.add(column);
				if (command.kind === "materialize_column") changed.add(name!);
				break;
			case "drop_index":
			case "clear_index":
				files.push({ kind: "drop_index", name: nameOf(command.name) });
				break;
			case "modify_column":
				if (!source.column(name!)) break;
				rows.push({ kind: "read_column", name: name! });
				files.push({ kind: "read_column", name: name! });
				changed.add(name!);
				break;
			case "drop_column":
			case "clear_column":
				// The name of a nested column stands for all columns in it.
				for (const column of source.columns) {
					if (column.name !== name && !column.name.startsWith(`${name}.`)) continue;
					files.push({ kind: "drop_column", name: column.name });
					dropped.add(column.name);
				}
				break;
		}
	}
	for (const [to, name] of renames) if (source.column(name)) files.push({ kind: "rename_column", name, to });
	if (rewritesAll) {
		const newNames = new Map(Array.from(renames, ([to, name]) => [name, to]));
		for (const column of source.columns) {
			const name = newNames.get(column.name) ?? column.name;
			// Columns that the table does not have any more are left out.
			if (dropped.has(column.name) || changed.has(name) || (name !== ROW_EXISTS && !schema.metadata.columns.get(name))) continue;
			rows.push({ kind: "read_column", name });
		}
	}
	return { rows, files };
}

/** Columns of the new part, those that were not written anew with their old types. */
function columnsAfter({ source, schema, renames }: MutationRequest, files: readonly FileCommand[], written: Header): NameAndType[] {
	if (source.isCompact) return [...written];
	const fresh = new Map(written.map((column) => [column.name, column]));
	const dropped = new Set(files.flatMap(({ kind, name }) => (kind === "drop_column" ? [name] : [])));
	const gone = new Set([...dropped, ...renames.values()]);
	const names = schema.metadata.columns.physical.map(({ name }) => name);
	if (source.hasDeletedRows || fresh.has(ROW_EXISTS)) names.push(ROW_EXISTS);
	return names.flatMap((name) => {
		const old = renames.get(name) ?? name;
		const type = fresh.get(name)?.type ?? (old === name && gone.has(name) ? undefined : source.column(old)?.type);
		return type ? [{ name, type }] : [];
	});
}

/** How the columns of the new part leave out default values. */
function sparsityAfter({ source, schema, renames }: MutationRequest, files: readonly FileCommand[], written: Header): PartSparsity {
	const ratio = schema.settings.number("ratio_of_defaults_for_sparse_serialization");
	const result = new PartSparsity([], ratio);
	const dropped = new Set(files.flatMap(({ kind, name }) => (kind === "drop_column" ? [name] : [])));
	const newNames = new Map(Array.from(renames, ([to, name]) => [name, to]));
	const fresh = new Map(written.map((column) => [column.name, column.type]));
	for (const [old, sparsity] of source.content.sparsity.columns) {
		if (dropped.has(old)) continue;
		const name = newNames.get(old) ?? old;
		const type = fresh.get(name);
		if (!type) result.columns.set(name, sparsity.clone());
		else if (ratio < 1 && supportsSparse(type)) {
			const inherited = new ColumnSparsity(type);
			inherited.inherit(sparsity);
			result.columns.set(name, inherited);
		}
	}
	return result;
}

/** Counts how many columns use each file. */
function countFiles(columns: Iterable<NameAndType>, sparsity: PartSparsity, checksums: Checksums): Map<string, number> {
	const counts = new Map<string, number>();
	for (const column of columns) {
		for (const file of filesOfColumn(column, sparsity.serialization(column), checksums)) counts.set(file, (counts.get(file) ?? 0) + 1);
	}
	return counts;
}

/** Files that the new part takes over, by their new names. */
function filesToTake(
	{ source, schema }: MutationRequest,
	commands: readonly FileCommand[],
	columns: Header,
	sparsity: PartSparsity,
	written: Header,
	indexes: readonly SkipIndex[],
	writesTtl: boolean,
): Map<string, string> {
	const { files, path, content } = source;
	const { checksums, markType } = content;
	const marks = markExtension(markType);
	const taken = new Map<string, string | undefined>();
	const both = (from: string, to: string | undefined): void => {
		for (const extension of [".bin", marks]) {
			if (!taken.has(from + extension)) taken.set(from + extension, to === undefined ? undefined : to + extension);
		}
	};
	const withoutIndex = (name: string): void => {
		for (const extension of [".idx", ".idx2", marks]) taken.set(`${name}${extension}`, undefined);
	};

	const uses = countFiles(source.columns, content.sparsity, checksums);
	for (const command of commands) {
		if (command.kind === "drop_index") {
			withoutIndex(`skp_idx_${command.name}`);
			continue;
		}
		const column = source.column(command.name)!;
		if (command.kind === "drop_column") {
			for (const file of source.filesOfColumn(column)) {
				const left = uses.get(file)! - 1;
				uses.set(file, left);
				if (left === 0) both(file, undefined);
			}
		} else if (command.kind === "rename_column") {
			const [from, to] = [escapeFileName(command.name), escapeFileName(command.to)];
			const longest = schema.settings.bool("replace_long_file_name_to_hash")
				? schema.settings.number("max_file_name_length")
				: Number.POSITIVE_INFINITY;
			source.serialization(column).streams([], (stream) => {
				const file = fileOfStream(command.name, stream, checksums);
				const name = streamFileName(command.name, stream).replace(from, () => to);
				if (file) both(file, name.length > longest ? hashedName(name) : name);
			});
		}
	}

	// Files of columns that are written anew. A file that is only read, since other columns share it, stays.
	const inNew = countFiles(columns, sparsity, checksums);
	const fresh = countFiles(written, sparsity, checksums);
	const old = countFiles(
		written.flatMap(({ name }) => source.column(name) ?? []),
		content.sparsity,
		checksums,
	);
	for (const file of fresh.keys()) both(file, undefined);
	for (const file of old.keys()) if (fresh.has(file) || !inNew.has(file)) both(file, undefined);
	for (const { description } of indexes) withoutIndex(indexFileName(description));

	const result = new Map<string, string>();
	for (const name of files.list(path)) {
		if (filesWithoutChecksum.has(name) || name === "serialization.json" || (writesTtl && name === "ttl.txt")) continue;
		const to = taken.has(name) ? taken.get(name) : name;
		if (to !== undefined) result.set(name, to);
	}
	return result;
}

/** Links files, and also folders with projections. */
function linkFiles(source: DataPart, path: string, names: ReadonlyMap<string, string>): void {
	const { files } = source;
	for (const [from, to] of names) {
		const [old, linked] = [`${source.path}/${from}`, `${path}/${to}`];
		if (files.isFolder(old)) {
			files.makeFolder(linked);
			for (const inner of files.list(old)) files.link(`${old}/${inner}`, `${linked}/${inner}`);
		} else files.link(old, linked);
	}
}

/** The same part under another name. */
export function clonePart(source: DataPart, path: string, name: PartName, schema: PartSchema): DataPart {
	const { files } = source;
	files.makeFolder(path);
	linkFiles(source, path, new Map(files.list(source.path).map((file) => [file, file])));
	const copy = new DataPart(files, path, name, schema, source.content);
	copy.modified = Date.now();
	return copy;
}

/** Applies commands to one part and writes the result as a new one. Files that do not change are shared by both. */
export async function mutatePart(request: MutationRequest): Promise<DataPart> {
	const { id, source, name, path, schema, rules, renames } = request;
	const commands = commandsForPart(request);
	const table = new PartTable(
		id,
		{
			name: `${id.database}.${id.name}`,
			schema,
			columns: schema.metadata.columns,
			rules,
			renames: () => renames,
			nameInErrors: "MergeTreeSequentialSource",
		},
		source,
	);
	source.readers++;
	try {
		if (renames.size === 0 && !(await touchesRows(request, commands, table))) return clonePart(source, path, name, schema);
		const isDynamic = commands.some((command) => {
			const column = source.column(columnOf(command) ?? "");
			return column !== undefined && hasDynamicStreams(column.type);
		});
		const rewritesAll = source.isCompact || isDynamic;
		const split = splitCommands(request, commands, rewritesAll);
		if (split.rows.length === 0) return changeFiles(request, split.files, undefined, undefined);
		const { context, partitionId } = request;
		const plan = await MutationPlan.create(split.rows, { id, schema, rules, context, part: source, partitionId });
		const steps = await plan.steps(table);
		const hasAll = plan.writesAll && (!source.hasDeletedRows || plan.written.includes(ROW_EXISTS));
		return rewritesAll || hasAll ? await writeAll(request, split.files, plan, steps) : await changeFiles(request, split.files, plan, steps);
	} finally {
		source.readers--;
	}
}

/** Runs the queries of a mutation, and gives blocks that also have the columns that keys and indexes are made of. */
async function* mutatedBlocks(
	request: MutationRequest,
	plan: MutationPlan,
	steps: PlanStep,
	indexes: readonly SkipIndex[],
	finish: (ending: Pick<PartEnding, "ttl" | "expired">) => void,
	withKey: boolean,
): AsyncGenerator<Block, void> {
	const { source, schema, time, pause, progress } = request;
	const context = contextFor(request.context);
	const run = await startPlan(steps, runningContextFor(request.context));
	const actions = withKey ? schema.keyActions(indexes) : [...new Set(indexes.map(({ description }) => description.actions))];
	const { metadata } = schema;
	let ttl: TtlTransform | undefined;
	if (plan.ttl) {
		const known = source.content.ttl;
		const options = { metadata, header: run.header, context, known, now: time, force: true, compact: source.isCompact };
		ttl = new TtlTransform(options, plan.ttl === "calculate");
	}
	const complete = (block: Block): Block => actions.reduce((all, one) => addComputed(one, all), block);
	for await (const { columns, rows } of run) {
		if (ttl?.dropsAll) break;
		const all = new Block(
			run.header.map((column, i) => ({ name: column.name, type: column.type, column: columns[i]!.full() })),
			rows,
		);
		const left = ttl ? ttl.run(all) : all;
		if (left && left.rows > 0) yield complete(left);
		const { readRows, readBytes } = context.progress;
		progress.memory = readBytes - progress.bytesRead;
		progress.rowsRead = readRows;
		progress.bytesRead = readBytes;
		if (left) {
			progress.rowsWritten += left.rows;
			progress.bytesWritten += bytesOf(left);
		}
		await pause();
	}
	const last = ttl?.run();
	if (last && last.rows > 0) yield complete(last);
	finish(ttl ? { ttl: ttl.finish(), expired: new Set(ttl.expired) } : { ttl: source.content.ttl });
}

/** Options that the new part has in common with the old one. */
function outputOptions(
	{ source, name, path, schema, context, uuid }: MutationRequest,
	columns: Header,
	sparsity: PartSparsity,
	indexes: readonly SkipIndex[],
): Omit<PartOutputOptions, "codec"> {
	const { markType, partition, ranges } = source.content;
	const { compact, adaptive, compressed } = markType;
	const { files } = source;
	const { settings } = context;
	return {
		files,
		path,
		name,
		schema,
		columns,
		sparsity,
		compact,
		inMemory: source.inMemory,
		adaptive,
		compressMarks: compressed,
		settings,
		indexes,
		partition,
		ranges,
		uuid,
		sync: syncsMerged(schema.settings, source.rows, source.bytes),
	};
}

const pickHeader = (header: Header, names: readonly string[]): Header =>
	names.map((name) => header.find((column) => column.name === name)!).map(({ name, type }) => ({ name, type }));

/** Writes all columns anew. */
async function writeAll(
	request: MutationRequest,
	commands: readonly FileCommand[],
	plan: MutationPlan,
	steps: PlanStep,
): Promise<DataPart> {
	const { source, schema, time, path } = request;
	const written = pickHeader(steps.header, plan.written);
	const columns = columnsAfter(request, commands, written);
	const sparsity = sparsityAfter(request, commands, written);
	const { content } = source;
	const dropped = new Set(commands.flatMap(({ kind, name }) => (kind === "drop_index" ? [name] : [])));
	const changesRows = plan.removesRows || plan.ttl !== undefined;
	const indexes: SkipIndex[] = [];
	const checksums = new Checksums();
	const taken = new Map<string, string>();
	const { files } = source;
	files.makeFolder(path);
	for (const index of schema.indexes) {
		const { name } = index.description;
		if (dropped.has(name)) continue;
		if (plan.indexes.has(name)) {
			indexes.push(index);
			continue;
		}
		for (const [file, checksum] of content.checksums.entries()) {
			if (!file.startsWith(`${indexFileName(index.description)}.`)) continue;
			taken.set(file, file);
			checksums.add(file, { size: checksum.size, hash: checksum.hash });
		}
	}
	linkFiles(source, path, taken);

	const output = new PartOutput({
		...outputOptions(request, columns, sparsity, indexes),
		codec: codecForPart(schema, content.ttl, time),
		granularity: changesRows ? undefined : content.granularity,
	});
	const counts = new PartSparsity(columns, schema.settings.number("ratio_of_defaults_for_sparse_serialization"));
	const ranges = new MinMaxIndex();
	let ending: PartEnding = {};
	const finish = (found: PartEnding): void => {
		ending = found;
	};
	for await (const block of mutatedBlocks(request, plan, steps, indexes, finish, true)) {
		for (const [name, sum] of counts.columns) sum.add(block.find(name)!.column);
		if (schema.partitionColumns.length > 0) ranges.update(schema.partitionColumns.map(({ name }) => block.find(name)!.column));
		output.write(block);
	}
	return output.finish({ ...ending, sparsity: counts, ranges, checksums, sequences: content.sequences });
}

/** Takes over most files, and writes only the columns that change. */
async function changeFiles(
	request: MutationRequest,
	commands: readonly FileCommand[],
	plan: MutationPlan | undefined,
	steps: PlanStep | undefined,
): Promise<DataPart> {
	const { source, path, schema } = request;
	const { content, files } = source;
	const written = plan && steps ? pickHeader(steps.header, plan.written) : [];
	const columns = columnsAfter(request, commands, written);
	const sparsity = sparsityAfter(request, commands, written);
	const indexes = schema.indexes.filter(({ description }) => plan?.indexes.has(description.name));
	const taken = filesToTake(request, commands, columns, sparsity, written, indexes, plan?.ttl !== undefined);
	files.makeFolder(path);
	linkFiles(source, path, taken);
	const checksums = new Checksums();
	for (const [from, to] of taken) {
		const checksum = content.checksums.get(from);
		if (checksum) checksums.add(to, checksum);
	}
	const options = { ...outputOptions(request, written, sparsity, indexes), codec: content.codec, granularity: content.granularity };
	const common: PartEnding = {
		ttl: content.ttl,
		columns,
		checksums,
		projections: content.projections,
		// Proton forgets it here, and then rows of a stream come twice: from the part and from the log.
		sequences: content.sequences,
		taken: { part: source, files: new Set(taken.values()) },
	};
	if (!plan || !steps) {
		const nothing = { checksums: new Checksums(), granularity: content.granularity, primaryIndex: [], replaced: [] };
		return finishPart(options, content.markType, nothing, source.rows, { ...common, memory: content.memory });
	}
	const output = new PartOutput(options, undefined, false);
	const counts = new PartSparsity(written, schema.settings.number("ratio_of_defaults_for_sparse_serialization"));
	let ending: PartEnding = {};
	const finish = (found: PartEnding): void => {
		ending = found;
	};
	for await (const block of mutatedBlocks(request, plan, steps, indexes, finish, false)) {
		for (const [name, sum] of counts.columns) sum.add(block.find(name)!.column);
		output.write(block);
	}
	return output.finish({ ...common, ...ending, sparsity: counts });
}
