import type { AggregateFunction } from "../../aggregates/aggregate-function.ts";
import { getAggregateFunction } from "../../aggregates/factory.ts";
import { type Column, ColumnNullable, ColumnVector, type Value } from "../../columns/index.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import type { ProfileEvent } from "../../common/counters.ts";
import type { ActionsDag } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { AggregationParams } from "../../processors/aggregation-params.ts";
import type { Aggregator } from "../../processors/aggregator.ts";
import type { Operator } from "../../processors/operator.ts";
import { ExpressionTransform, FilterTransform } from "../../processors/operators/expression.ts";
import { ColumnCodec } from "../../serialization/column-codec.ts";
import { type DataType, parseType } from "../../types/index.ts";
import { DiskFiles } from "../disk-files.ts";
import type { MarkRange } from "../mergetree/marks.ts";
import type { DataPart } from "../mergetree/part.ts";
import { blocksOf, type ReadPlan } from "../mergetree/part-stream.ts";
import type { PlainSchema } from "../mergetree/plain-schema.ts";
import { ReadPartsOperator } from "../mergetree/read-operator.ts";
import type { PartSchema } from "../mergetree/schema.ts";
import type { SelectedPart } from "../mergetree/select.ts";
import type { Place, PlainContext } from "./messages.ts";
import { OpenPieces } from "./open-pieces.ts";
import { actionsOf, OnlyHere, type PlainActions, plainActions } from "./plain-actions.ts";

/** `GROUP BY` over parts on the disk, cut into pieces that threads work on. */

interface PlainFilter {
	readonly actions: PlainActions;
	readonly column: string;
}

type PlainStep =
	| { readonly kind: "expression"; readonly actions: PlainActions }
	| { readonly kind: "filter"; readonly actions: PlainActions; readonly column: string; readonly remove: boolean };

type PlainHeader = readonly (readonly [name: string, type: string])[];

interface PlainAggregate {
	readonly name: string;
	readonly function: string;
	readonly types: readonly string[];
	readonly parameters: readonly Value[];
	readonly arguments: readonly string[];
}

/** What a thread has to know of a query. */
export interface AggregateTask {
	readonly id: number;
	readonly schemaId: number;
	readonly schema: PlainSchema;
	readonly schemaContext: PlainContext;
	readonly context: PlainContext;
	/** `id` tells parts apart that had the same place one after the other. */
	readonly parts: readonly (Place & {
		readonly id: number;
		readonly name: string;
		readonly index: number;
		readonly renames: ReadonlyMap<string, string> | undefined;
	})[];
	readonly names: readonly string[];
	readonly virtuals: PlainHeader;
	readonly filters: readonly PlainFilter[];
	readonly plan: Pick<ReadPlan, "keep" | "withDeleted" | "sampleFactor" | "shard" | "maxRows" | "maxBytes" | "startsSmall" | "reversed">;
	readonly sourceName: string;
	readonly header: PlainHeader;
	readonly steps: readonly PlainStep[];
	readonly keys: readonly string[];
	readonly aggregates: readonly PlainAggregate[];
	readonly constantKeys: boolean;
	readonly emptyResultForEmptySet: boolean;
	/** With more groups in a piece it does not pay to work in threads. */
	readonly mostGroups: number;
	readonly pieces: readonly Piece[];
	/** The memory of {@link OpenPieces}. */
	readonly open: Int32Array<SharedArrayBuffer>;
}

/** Granules of one or more parts, named by their numbers in the task. */
export type Piece = readonly { readonly part: number; readonly blocks: readonly MarkRange[] }[];

/** What an operator has given for a piece. */
export type Counts = { rows: number; bytes: number; time: number };

/** The groups of a piece, in the order in which they have come up. */
export interface PieceResult {
	readonly groups: number;
	/** Their keys and then the states of each function. */
	readonly saved: Uint8Array;
	readonly readRows: number;
	readonly readBytes: number;
	/** From the source on. */
	readonly given: readonly Counts[];
	readonly events: readonly (readonly [ProfileEvent, number])[];
}

export const plainHeader = (header: Iterable<NameAndType>): PlainHeader => Array.from(header, ({ name, type }) => [name, type.name]);
export const headerOf = (plain: PlainHeader): NameAndType[] => plain.map(([name, type]) => ({ name, type: parseType(type) }));

/**
 * Functions whose states, put together in the order of the rows, are what one state of all rows would be. The states are small: those of
 * `uniq` could be put together too, but that takes as long as to make them.
 */
const mergeable = new Set(["count", "sum", "avg", "min", "max", "any", "any_last", "arg_min", "arg_max"]);
const isFloat = (type: DataType): boolean => /float/.test(type.name);
const baseOf = ({ name }: AggregateFunction): string => name.replace(/_if$/, "");
const isCompared = (call: AggregateFunction): boolean => /^(arg_)?(min|max)$/.test(baseOf(call));

function plainAggregate(
	{ name, function: call, arguments: args }: AggregationParams["aggregates"][number],
	context: QueryContext,
): PlainAggregate {
	const { argumentTypes, parameters, resultType } = call;
	if (!mergeable.has(baseOf(call))) throw new OnlyHere(`function ${call.name}`);
	if (/^(sum|avg)/.test(call.name) && argumentTypes.some(isFloat)) throw new OnlyHere(`${call.name} of floats, which depends on the order`);
	// Such a state cannot be read again if the result is null.
	if (/^arg_/.test(call.name) && argumentTypes.some(({ id }) => id === "nullable"))
		throw new OnlyHere(`${call.name} of values that can be null`);
	const again = getAggregateFunction(call.name, argumentTypes, parameters, context.settings);
	if (again.constructor !== call.constructor || again.resultType.name !== resultType.name) throw new OnlyHere(`function ${call.name}`);
	return { name, function: call.name, types: argumentTypes.map((type) => type.name), parameters, arguments: args };
}

export const aggregatesOf = (list: readonly PlainAggregate[], context: QueryContext): AggregationParams["aggregates"] =>
	list.map(({ name, function: call, types, parameters, arguments: args }) => ({
		name,
		function: getAggregateFunction(call, types.map(parseType), parameters, context.settings),
		parameters,
		arguments: args,
	}));

/** Where rows come from and what is done to them before they are grouped, from the source on. */
export interface Chain {
	readonly source: ReadPartsOperator;
	readonly steps: readonly (ExpressionTransform | FilterTransform)[];
}

/** The steps below an aggregation down to the reading of parts. Undefined if the rows come from elsewhere, or if a step has a state. */
export function chainOf(input: Operator): Chain | undefined {
	const steps: (ExpressionTransform | FilterTransform)[] = [];
	let at = input;
	while (at instanceof ExpressionTransform || at instanceof FilterTransform) {
		if (at.hasState || (at instanceof FilterTransform && at.filter.streaming)) return undefined;
		steps.unshift(at);
		at = at.input;
	}
	return at instanceof ReadPartsOperator ? { source: at, steps } : undefined;
}

/** What can be made into a {@link Chain} again and again, each time over other granules. */
export interface ChainPattern {
	readonly source: Pick<ReadPartsOperator, "options">;
	readonly steps: Chain["steps"];
}

/** The same steps for some of the granules. All that they read is counted by `count`. */
export function chainFor(
	{ source, steps }: ChainPattern,
	parts: readonly SelectedPart[],
	count: (rows: number, bytes: number) => void,
): Operator[] {
	const operators: Operator[] = [new ReadPartsOperator(parts, { ...source.options, count })];
	for (const step of steps) {
		const input = operators.at(-1)!;
		if (step instanceof ExpressionTransform) operators.push(new ExpressionTransform(input, step.dag));
		else operators.push(new FilterTransform(input, step.dag, step.filter.column, step.filter.remove, false));
	}
	return operators;
}

/** What threads take is not counted while they work, so a query with limits does without them. */
const settingsWithLimits = [
	"max_memory_usage",
	"max_memory_usage_for_user",
	"max_bytes_before_external_group_by",
	"max_rows_to_group_by",
	"max_rows_to_read",
	"max_bytes_to_read",
	"max_rows_to_read_leaf",
	"max_bytes_to_read_leaf",
	"min_execution_speed",
	"min_execution_speed_bytes",
	"max_execution_speed",
	"max_execution_speed_bytes",
];

const partIds = new WeakMap<DataPart, number>();
let lastPart = 0;

function idOf(part: DataPart): number {
	let id = partIds.get(part);
	if (id === undefined) partIds.set(part, (id = ++lastPart));
	return id;
}

export interface TaskOptions {
	readonly context: QueryContext;
	readonly params: AggregationParams;
	readonly mostGroups: number;
	readonly plainContext: (context: QueryContext) => PlainContext;
	readonly schemaOf: (
		schema: PartSchema,
		onlyKeys: boolean,
	) => { readonly id: number; readonly plain: PlainSchema; readonly context: PlainContext } | undefined;
}

/** What threads have to know. Throws {@link OnlyHere} with the reason if this cannot be told. */
export function taskOf(id: number, { source, steps }: Chain, pieces: readonly Piece[], options: TaskOptions): AggregateTask {
	const { context, params } = options;
	const { settings } = context;
	const limit = settingsWithLimits.find((name) => settings.number(name) > 0);
	if (limit) throw new OnlyHere(`the setting ${limit}`);
	if (params.onlyMerge || params.overflowRow) throw new OnlyHere("the form of the aggregation");
	const { plan, sample, header } = source.options;
	if (sample || plan.reversed || plan.startsSmall || plan.maxColumnBytes) throw new OnlyHere("the way of reading");
	const { schema, name } = source.parts[0]!.part;
	if (plan.columns !== schema.metadata.columns) throw new OnlyHere("columns that are not those of the parts");
	const known = options.schemaOf(schema, name.days !== undefined);
	if (!known) throw new OnlyHere("the definition of the table");
	const parts = [...new Set(source.parts.map(({ part }) => part))].map((part) => {
		const { files } = part;
		if (plan.limitOf?.(files)) throw new OnlyHere("a limit for the speed of reading");
		if (part.inMemory || part.parent || !(files instanceof DiskFiles) || part.schema !== schema) throw new OnlyHere(`part ${part.name}`);
		const { index } = source.parts.find((selected) => selected.part === part)!;
		return { root: files.root, path: part.path, id: idOf(part), name: String(part.name), index, renames: plan.renames?.(part) };
	});
	const plainSteps = steps.map((step): PlainStep => {
		const actions = plainActions(step.dag);
		return step instanceof ExpressionTransform
			? { kind: "expression", actions }
			: { kind: "filter", actions, column: step.filter.column, remove: step.filter.remove };
	});
	const { keep, withDeleted, sampleFactor, shard, maxRows, maxBytes, startsSmall, reversed } = plan;
	return {
		id,
		schemaId: known.id,
		schema: known.plain,
		schemaContext: known.context,
		context: options.plainContext(context),
		parts,
		names: plan.names,
		virtuals: Array.from(plan.virtuals, ([name, type]) => [name, type.name] as const),
		filters: plan.filters.map(({ actions, column }) => ({ actions: plainActions(actions), column })),
		plan: { keep, withDeleted, sampleFactor, shard, maxRows, maxBytes, startsSmall, reversed },
		sourceName: source.options.name,
		header: plainHeader(header),
		steps: plainSteps,
		keys: params.keys,
		aggregates: params.aggregates.map((aggregate) => plainAggregate(aggregate, context)),
		constantKeys: params.constantKeys,
		emptyResultForEmptySet: params.emptyResultForEmptySet,
		mostGroups: options.mostGroups,
		pieces,
		open: new OpenPieces(pieces.length).shared,
	};
}

/** Cuts the granules into pieces of about so many rows, each of whole blocks. */
export function piecesOf({ source }: Chain, rows: number): Piece[] {
	const parts = [...new Set(source.parts.map(({ part }) => part))];
	const pieces: Piece[] = [];
	let piece: { part: number; blocks: MarkRange[] }[] = [];
	let count = 0;
	const cut = (): void => {
		if (piece.length > 0) pieces.push(piece);
		piece = [];
		count = 0;
	};
	for (const selected of source.parts) {
		const part = parts.indexOf(selected.part);
		let blocks: MarkRange[] | undefined;
		for (const block of blocksOf(selected, source.options.plan)) {
			if (!blocks) piece.push({ part, blocks: (blocks = []) });
			blocks.push(block);
			count += selected.part.granularity.rowsIn(block.begin, block.end);
			if (count < rows) continue;
			cut();
			blocks = undefined;
		}
	}
	cut();
	return pieces;
}

export const partsOfPiece = (piece: Piece, parts: readonly Pick<SelectedPart, "part" | "index">[]): SelectedPart[] =>
	piece.map(({ part, blocks }) => ({ ...parts[part]!, ranges: blocks }));

const keyCodec = (header: Header, { keys }: AggregationParams): ColumnCodec =>
	new ColumnCodec(keys.map((key) => header.find(({ name }) => name === key)!.type));

/** All groups of an aggregation over rows with this header. */
export function saveGroups(aggregator: Aggregator, header: Header): Pick<PieceResult, "groups" | "saved"> {
	const { params, empty, size } = aggregator;
	if (empty) return { groups: 0, saved: new Uint8Array() };
	const groups = Uint32Array.from({ length: size }, (_, i) => i);
	const output = new ByteWriter();
	keyCodec(header, params).write(output, aggregator.keys(groups), 0, size);
	aggregator.save(groups, output);
	return { groups: size, saved: output.copy() };
}

/** Adds groups that {@link saveGroups} has packed to those of another aggregation. */
export function mergeGroups(aggregator: Aggregator, header: Header, { groups, saved }: PieceResult): void {
	if (groups === 0) return;
	const input = new ByteReader(saved);
	aggregator.mergeSaved(keyCodec(header, aggregator.params).read(input, groups), groups, input);
}

/** Values that are not a number make the least and the greatest value depend on where a piece begins. */
export function checkCompared({ aggregates }: AggregationParams, header: Header, columns: readonly Column[]): void {
	for (const { function: call, arguments: args } of aggregates) {
		if (!isCompared(call)) continue;
		for (const name of args) {
			const at = header.findIndex((column) => column.name === name);
			if (!isFloat(header[at]!.type)) continue;
			let column = columns[at]!.full();
			if (column instanceof ColumnNullable) column = column.nested;
			if (!(column instanceof ColumnVector)) throw new OnlyHere(`${call.name} of floats inside of others`);
			const data = column.data as Float64Array;
			for (let i = 0; i < data.length; i++) if (Number.isNaN(data[i])) throw new OnlyHere("values that are not a number");
		}
	}
}

/** The steps of a task again, over parts that the thread has opened. */
export function chainOfTask(task: AggregateTask, schema: PartSchema, context: QueryContext): Chain {
	const { plan, header, names, virtuals, filters, sourceName, steps } = task;
	const options = {
		name: sourceName,
		header: headerOf(header),
		plan: {
			...plan,
			context,
			columns: schema.metadata.columns,
			names,
			virtuals: new Map(headerOf(virtuals).map(({ name, type }) => [name, type])),
			filters: filters.map(({ actions, column }) => ({ actions: actionsOf(actions, context), column })),
		},
		count: () => {},
	};
	const source = new ReadPartsOperator([], options);
	const made: (ExpressionTransform | FilterTransform)[] = [];
	const cached = new Map<PlainActions, ActionsDag>();
	for (const step of steps) {
		const dag = cached.get(step.actions) ?? actionsOf(step.actions, context);
		const input = made.at(-1) ?? source;
		made.push(
			step.kind === "expression" ? new ExpressionTransform(input, dag) : new FilterTransform(input, dag, step.column, step.remove, false),
		);
	}
	return { source, steps: made };
}
