import { type Column, concatColumns } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { ActionsDag } from "../../interpreter/actions.ts";
import { castColumn, castFunction } from "../../interpreter/cast.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { evaluateOrName } from "../../interpreter/evaluate.ts";
import type { Stage } from "../../interpreter/query.ts";
import { columnsOf } from "../../interpreter/table-reading.ts";
import { TableWriter } from "../../interpreter/table-writer.ts";
import type { AlterCommand, Expression, LiteralValue, SelectQuery } from "../../parser/ast.ts";
import { formatNode } from "../../parser/index.ts";
import { Chunk } from "../../processors/chunk.ts";
import { ChunksSource } from "../../processors/operators/sources.ts";
import type { PipelineModel } from "../../processors/pipeline-model.ts";
import { buildPlan, type PlanOutput, PlanStep } from "../../processors/plan.ts";
import { UnionStep } from "../../processors/steps/combining.ts";
import { ExpressionStep, FilterStep } from "../../processors/steps/expression.ts";
import { ReadFromPreparedSourceStep } from "../../processors/steps/sources.ts";
import { types } from "../../types/index.ts";
import { resolveSubcolumn } from "../../types/subcolumns.ts";
import { alterName } from "../alter-commands.ts";
import { backgroundContext } from "../background-context.ts";
import { DefaultsFiller } from "../defaults.ts";
import { checkNoViews } from "../dependent-views.ts";
import {
	nameWithUuid,
	type OptimizeRequest,
	type ReadRequest,
	type Sink,
	Table,
	type TableChange,
	type TableFeatures,
	type TableId,
	type TableMetadata,
} from "../table.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { type EngineArguments, registerTableEngine } from "./registry.ts";

/** Seconds, rows and bytes. */
interface Thresholds {
	readonly time: number;
	readonly rows: number;
	readonly bytes: number;
}

interface BufferOptions {
	/** Rows are thrown away if there is none. */
	readonly destination: TableId | undefined;
	readonly layers: number;
	/** The rows are written if all of them are exceeded. */
	readonly least: Thresholds;
	/** The rows are written if one of them is exceeded. */
	readonly most: Thresholds;
	/** The same, but only looked at in the background. 0 means none. */
	readonly flush: Thresholds;
	readonly insertsMaterialized: boolean;
}

const seconds = (): number => Math.floor(Date.now() / 1000);

/** Rows that wait together to be written. */
class Layer {
	blocks: Block[] = [];
	rows = 0;
	bytes = 0;
	firstWrite = 0;
	/** Settled when nothing of the layer is being written. */
	busy: Promise<void> | undefined;

	add(block: Block, bytes: number): void {
		this.firstWrite ||= seconds();
		this.blocks.push(block);
		this.rows += block.rows;
		this.bytes += bytes;
	}

	clear(): void {
		this.blocks = [];
		this.rows = 0;
		this.bytes = 0;
		this.firstWrite = 0;
	}

	/** All rows as one block. */
	get block(): Block | undefined {
		const [first] = this.blocks;
		if (this.blocks.length > 1) {
			const columns = first!.columns.map((column, i) => ({
				...column,
				column: concatColumns(this.blocks.map(({ columns }) => columns[i]!.column)),
			}));
			this.blocks = [new Block(columns, this.rows)];
		}
		return this.blocks[0];
	}
}

/** Reads the rows of all layers. The conditions of `PREWHERE` do not show. */
class ReadFromBuffers extends PlanStep {
	readonly name = "ReadFromPreparedSource";
	readonly #steps: PlanStep;

	constructor(steps: PlanStep) {
		super();
		this.#steps = steps;
		this.description = "Read from buffers of Buffer table";
	}

	protected override computeOutput(): PlanOutput {
		return this.#steps.output;
	}

	build(_inputs: readonly [], context: QueryContext) {
		return buildPlan(this.#steps, context);
	}

	override modelPipeline(_inputs: readonly [], context: QueryContext): PipelineModel {
		const model = (step: PlanStep): PipelineModel => step.modelPipeline(step.inputs.map(model), context);
		return model(this.#steps);
	}
}

const alterable = new Set<AlterCommand["kind"]>([
	"add_column",
	"modify_column",
	"drop_column",
	"clear_column",
	"comment_column",
	"modify_comment",
]);

function convert(step: PlanStep, header: Header, context: QueryContext, description = ""): PlanStep {
	const target = header.map(({ name, type }) => ({ name, type }));
	const actions = ActionsDag.converting(context, step.header, target, "name", castFunction(), types.string);
	return new ExpressionStep(step, actions, description);
}

function haveSameColumns(a: Header, b: Header): boolean {
	return (
		a.length === b.length &&
		a.every(({ name, type, constant }, i) => name === b[i]!.name && type.equals(b[i]!.type) && !constant === !b[i]!.constant)
	);
}

/** Collects rows in memory and writes them into another table when there are enough of them, or when they have waited long enough. */
export class BufferTable extends Table {
	readonly engine = "Buffer";
	readonly #options: BufferOptions;
	readonly #context: QueryContext;
	readonly #layers: readonly Layer[];
	#cancel: (() => void) | undefined;

	constructor(id: TableId, metadata: TableMetadata, options: BufferOptions, context: QueryContext) {
		super(id, metadata);
		this.#options = options;
		this.#context = backgroundContext(context.engine);
		this.#layers = Array.from({ length: options.layers }, () => new Layer());
	}

	#log(level: "warning" | "error" | "debug", message: string): void {
		this.#context.engine.log(level, `StorageBuffer (${this.id.database}.${this.id.name})`, message);
	}

	/** The table that rows go to, if there is one and it is there. */
	get #destination(): Table | undefined {
		const { destination } = this.#options;
		return destination && this.#context.catalog.find(destination);
	}

	/** The same for a query, which cannot do without it. */
	#destinationToRead(): Table | undefined {
		const { destination } = this.#options;
		if (!destination) return undefined;
		const table = this.#context.catalog.get(destination);
		if (table === this) throw new DbError("INFINITE_LOOP", "Destination stream is myself. Read will cause infinite loop.");
		return table;
	}

	override get features(): TableFeatures {
		const destination = this.#destination;
		return {
			subcolumns: true,
			final: true,
			sampling: true,
			trivialCount: true,
			indexForIn: true,
			prewhere: destination !== undefined && destination !== this && (destination.features.prewhere ?? false),
		};
	}

	override stage(wanted: Stage, query: SelectQuery, context: QueryContext): Stage {
		return this.#destinationToRead()?.stage(wanted, query, context) ?? "fetch_columns";
	}

	override async read(request: ReadRequest): Promise<PlanStep> {
		const destination = this.#destinationToRead();
		if (destination) request.context.use(destination);
		await Promise.all(this.#layers.map(({ busy }) => busy));
		const stored = destination && (await this.#readDestination(destination, request));
		const buffered = this.#readLayers(request);
		if (!stored) return buffered;
		const converted = haveSameColumns(stored.header, buffered.header) ? stored : convert(stored, buffered.header, request.context);
		return new UnionStep([converted, buffered], 0, "Unite sources from Buffer table");
	}

	async #readDestination(destination: Table, request: ReadRequest): Promise<PlanStep | undefined> {
		const { columns: names, context } = request;
		const own = columnsOf(this, names);
		const theirs = destination.metadata.columns;
		const typeThere = (name: string) => theirs.get(name)?.type ?? resolveSubcolumn(theirs, name)?.part.type;
		if (own.every(({ name, type }) => typeThere(name)?.equals(type))) return destination.read(request);

		const there = `Destination stream ${nameWithUuid(destination.id)}`;
		const columns = names.filter((name) => {
			const type = typeThere(name);
			if (!type) this.#log("warning", `${there} doesn't have column ${name}. The default values are used.`);
			return type !== undefined;
		});
		if (columns.length === 0) {
			this.#log("warning", `${there} has no common columns with block in buffer. Block of data is skipped.`);
			return undefined;
		}
		const step = await destination.read({ ...request, columns });
		const header = this.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
		const { actions } = new DefaultsFiller(step.header, header, this.metadata.columns, context, { asStep: true });
		const complete = actions ? new ExpressionStep(step, actions, "Add columns missing in destination table") : step;
		return convert(complete, header, context, "Convert destination stream columns to Buffer structure");
	}

	#readLayers({ columns, context, prewhere }: ReadRequest): PlanStep {
		const header = columnsOf(this, columns);
		// What is there now, so that rows which are written before the query comes to them are not seen twice.
		const blocks = this.#layers.map(({ block }) => block);
		const take = (block: Block): Column[] =>
			header.map(({ name, type }) => {
				const own = block.find(name);
				if (own) return own.column;
				const found = resolveSubcolumn({ get: (whole) => block.find(whole) }, name);
				return found ? castColumn(found.part.extract(found.column.column), found.part.type, type, context) : type.defaults(block.rows);
			});
		const source = () =>
			new ChunksSource(
				"Buffer",
				header,
				blocks.flatMap((block) => (block ? new Chunk(take(block), block.rows) : [])),
			);
		let step: PlanStep = new ReadFromPreparedSourceStep(header, source, { processor: "Buffer", streams: this.#layers.length });
		if (prewhere?.rowFilter) step = new FilterStep(step, prewhere.rowFilter.actions, prewhere.rowFilter.column, false);
		if (prewhere) step = new FilterStep(step, prewhere.actions, prewhere.column, prewhere.removeColumn);
		return new ReadFromBuffers(step);
	}

	override write(): Sink {
		const header = this.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
		return {
			header,
			write: (chunk) => this.#take(header, chunk),
			finish: () => {},
			abort: () => {},
		};
	}

	async #take(header: Header, { columns, rows, byteSize }: Chunk): Promise<void> {
		if (rows === 0) return;
		if (this.#destination === this) {
			throw new DbError("INFINITE_LOOP", "Destination stream is myself. Write will cause infinite loop.");
		}
		const block = new Block(
			header.map((column, i) => ({ ...column, column: columns[i]!.full() })),
			rows,
		);
		const { most } = this.#options;
		if (rows > most.rows || byteSize > most.bytes) {
			this.#log("debug", `Writing block with ${rows} rows, ${byteSize} bytes directly.`);
			await this.#store(block);
			return;
		}
		const layer = await this.#freeLayer();
		if (this.#isFull(layer, true, rows, byteSize)) await this.#flush(layer, false);
		layer.add(block, byteSize);
		this.#schedule();
	}

	/** The layer with the fewest rows of those that are not being written. */
	async #freeLayer(): Promise<Layer> {
		for (;;) {
			const free = this.#layers.filter(({ busy }) => !busy);
			if (free.length > 0) return free.reduce((best, layer) => (layer.rows < best.rows ? layer : best));
			await Promise.race(this.#layers.map(({ busy }) => busy));
		}
	}

	/** `direct` means that rows are coming; else it is the background that looks. */
	#isFull(layer: Layer, direct: boolean, moreRows = 0, moreBytes = 0): boolean {
		const passed: Thresholds = {
			time: layer.firstWrite ? seconds() - layer.firstWrite : 0,
			rows: layer.rows + moreRows,
			bytes: layer.bytes + moreBytes,
		};
		const { least, most, flush } = this.#options;
		const kinds = ["time", "rows", "bytes"] as const;
		if (kinds.every((kind) => passed[kind] > least[kind])) return true;
		if (kinds.some((kind) => passed[kind] > most[kind])) return true;
		return !direct && kinds.some((kind) => flush[kind] > 0 && passed[kind] > flush[kind]);
	}

	/** Writes the rows of a layer. They stay in it if that fails. */
	async #flush(layer: Layer, onlyIfFull: boolean): Promise<void> {
		while (layer.busy) await layer.busy;
		if (onlyIfFull && !this.#isFull(layer, false)) return;
		const { block } = layer;
		if (!block) return;
		const writing = this.#store(block);
		layer.busy = writing.then(
			() => {
				layer.clear();
				layer.busy = undefined;
			},
			() => {
				layer.busy = undefined;
			},
		);
		await layer.busy;
		await writing;
	}

	/** Writes the columns that the other table has too. */
	async #store(block: Block): Promise<void> {
		if (!this.#options.destination) return;
		const table = this.#destination;
		const there = `Destination stream ${nameWithUuid(table?.id ?? this.#options.destination)}`;
		if (!table) {
			this.#log("error", `${there} doesn't exist. Block of data is discarded.`);
			return;
		}
		const { ordinary, physical } = table.metadata.columns;
		const context = backgroundContext(this.#context.engine);
		const columns = (this.#options.insertsMaterialized ? physical : ordinary).flatMap(({ name, type }) => {
			const own = block.find(name);
			if (!own) return [];
			if (own.type.equals(type)) return own;
			const change = `${type.name} != ${own.type.name}`;
			this.#log("warning", `${there} have different type of column ${name} (${change}). Block of data is converted.`);
			return { name, type, column: castColumn(own.column, own.type, type, context) };
		});
		if (columns.length === 0) {
			this.#log("error", `${there} have no common columns with block in buffer. Block of data is discarded.`);
			return;
		}
		if (columns.length !== block.columns.length) {
			this.#log(
				"warning",
				`Not all columns from block in buffer exist in destination stream ${nameWithUuid(table.id)}. Some are discarded.`,
			);
		}
		// Its data stay at least until the block is there.
		const release = table.users.add({});
		try {
			await writeBlock(table, new Block(columns, block.rows), context);
		} finally {
			release();
		}
	}

	async #flushAll(onlyIfFull: boolean): Promise<void> {
		for (const layer of this.#layers) await this.#flush(layer, onlyIfFull);
	}

	/** Looks again when the rows may have waited long enough. */
	#schedule(): void {
		const filled = this.#layers.filter(({ rows }) => rows > 0);
		if (filled.length === 0) return;
		const waited = seconds() - Math.min(...filled.map(({ firstWrite }) => firstWrite));
		const { least, most } = this.#options;
		const wait = Math.max(1, Math.min(least.time, most.time) - waited);
		this.#cancel?.();
		// Timers cannot wait longer than this.
		const milliseconds = Math.min(wait * 1000, 2 ** 31 - 1);
		this.#cancel = this.#context.engine.background.schedule(() => this.#flushInBackground(), milliseconds, "flush of a buffer");
	}

	async #flushInBackground(): Promise<void> {
		this.#cancel = undefined;
		try {
			await this.#flushAll(true);
		} catch (error) {
			this.#log("error", String(error));
		}
		this.#schedule();
	}

	override totalRows(settings: QueryContext["settings"]): number | undefined {
		const rows = this.#destination?.totalRows(settings);
		return rows === undefined ? undefined : this.#layers.reduce((sum, layer) => sum + layer.rows, rows);
	}

	override totalBytes(): number {
		return this.#layers.reduce((sum, layer) => sum + layer.bytes, 0);
	}

	override async optimize({ partition, final, deduplicate }: OptimizeRequest): Promise<boolean> {
		const given = partition ? "Partition" : final ? "FINAL" : deduplicate ? "DEDUPLICATE" : undefined;
		if (given) throw new DbError("NOT_IMPLEMENTED", `${given} cannot be specified when optimizing storage of type Buffer`);
		await this.#flushAll(false);
		return true;
	}

	override async checkAlter(commands: readonly AlterCommand[], context: QueryContext): Promise<void> {
		this.allowOnly(commands, ({ kind }) => alterable.has(kind));
		for (const command of commands) if (command.kind === "drop_column") await checkNoViews(this, alterName(command.name), context);
	}

	override async alter(change: TableChange, context: QueryContext): Promise<void> {
		// No rows with the old columns must be left.
		await this.#flushAll(false);
		await super.alter(change, context);
	}

	override async shutdown(dropping?: boolean): Promise<void> {
		this.#cancel?.();
		if (dropping) return;
		try {
			await this.#flushAll(false);
		} catch (error) {
			this.#log("error", String(error));
		}
	}
}

/** Writes a block into another table. */
async function writeBlock(table: Table, { columns, rows }: Block, context: QueryContext): Promise<void> {
	const header = columns.map(({ name, type }) => ({ name, type }));
	const writer = await TableWriter.open(table, header, context);
	try {
		const values = columns.map(({ column }) => column);
		await writer.write(new Chunk(values, rows));
	} catch (error) {
		writer.abort(error);
		throw error;
	}
	await writer.finish();
}

const fieldNames: Record<string, string> = { string: "String", null: "Null", array: "Array", tuple: "Tuple", map: "Map" };

function toNumber(value: LiteralValue): number {
	if ("value" in value && ["boolean", "bigint", "number"].includes(typeof value.value)) return Math.trunc(Number(value.value));
	throw new DbError("CANNOT_CONVERT_TYPE", `Cannot convert ${fieldNames[value.type] ?? value.type} to unsigned long`);
}

async function readArguments({ args, context }: EngineArguments): Promise<BufferOptions> {
	if (args.length < 9 || args.length > 12) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			"Storage Buffer requires from 9 to 12 parameters:  destination_database, destination_table, num_buckets, min_time, max_time, min_rows, max_rows, min_bytes, max_bytes[, flush_time, flush_rows, flush_bytes].",
		);
	}
	const literal = (value: LiteralValue): Expression => ({ kind: "literal", value });
	args[0] = literal(await evaluateOrName(args[0]!, context));
	args[1] = literal(await evaluateOrName(args[1]!, context));
	const values = args.map((argument, i) => {
		if (argument.kind === "literal") return argument.value;
		throw new DbError("BAD_ARGUMENTS", `Storage Buffer expects a literal as an argument #${i}, got '${formatNode(argument)}' instead`);
	});
	const [database, name] = ["destination_database", "destination_table"].map((what, i) => {
		const value = values[i]!;
		if (value.type === "string") return value.value;
		throw new DbError("BAD_ARGUMENTS", `Argument '${what}' must be a literal with type string, got ${value.type}`);
	});
	const numbers = values.slice(2).map(toNumber);
	const [layers, leastTime, mostTime, leastRows, mostRows, leastBytes, mostBytes, flushTime = 0, flushRows = 0, flushBytes = 0] = numbers;
	return {
		destination: name ? { database: database || context.currentDatabase, name } : undefined,
		layers: layers!,
		least: { time: leastTime!, rows: leastRows!, bytes: leastBytes! },
		most: { time: mostTime!, rows: mostRows!, bytes: mostBytes! },
		flush: { time: flushTime, rows: flushRows, bytes: flushBytes },
		insertsMaterialized: context.settings.bool("insert_allow_materialized_columns"),
	};
}

registerTableEngine("Buffer", {
	features: { parallelInsert: true, schemaInference: true },
	async create(given) {
		const { id, columns, context } = given;
		const options = await readArguments(given);
		const known = columns.size > 0 || !options.destination ? columns : context.catalog.get(options.destination).metadata.columns;
		return new BufferTable(id, plainMetadata({ ...given, columns: known }), options, context);
	},
});
