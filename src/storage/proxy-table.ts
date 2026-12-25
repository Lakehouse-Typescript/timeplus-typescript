import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { ActionsDag } from "../interpreter/actions.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { interpretQuery, type Stage } from "../interpreter/query.ts";
import { canTrackChanges, isKeyedStorage, rewriteAsChangelogQuery, type StreamSemantic, semanticOf } from "../interpreter/rewrite/index.ts";
import type { PreparedSets } from "../interpreter/set.ts";
import type { SelectQuery, SelectUnion } from "../parser/ast.ts";
import { cloneNode } from "../parser/index.ts";
import type { PlanStep } from "../processors/plan.ts";
import { ChangelogConvertStep } from "../streaming/changelog-convert.ts";
import { DedupStep } from "../streaming/dedup.ts";
import { sessionEnd, sessionStart, timestampColumn } from "../streaming/names.ts";
import { RowifyStep } from "../streaming/rowify.ts";
import { type TimestampExpression, TimestampStep } from "../streaming/timestamp.ts";
import { WindowAssignmentStep } from "../streaming/window-assignment.ts";
import { makeWindow, type StreamingWindow, type WindowSizes } from "../streaming/windows.ts";
import { types } from "../types/index.ts";
import type { ColumnsDescription } from "./columns.ts";
import { metadataOf } from "./rows-table.ts";
import { type ReadRequest, type StorageSemantic, type StreamFacts, Table, type TableFeatures, type TableId } from "./table.ts";

const deltaColumn = "_tp_delta";

export type ProxyFunction = "table" | "python" | "dedup" | "rowify" | "tumble" | "hop" | "session" | "changelog";

/** Functions may only be put around those with a lower number. */
const order: Readonly<Record<ProxyFunction, number>> = {
	table: 1,
	python: 1,
	dedup: 2,
	rowify: 3,
	tumble: 4,
	hop: 4,
	session: 4,
	changelog: 5,
};

/** The arguments of a function behind the table, after their analysis. */
export interface ProxyArguments {
	readonly actions: ActionsDag;
	/** The results, one for each argument that is an expression. */
	readonly columns: Header;
	/** Columns of the table that the expressions need. */
	readonly inputs: readonly string[];
	/** Columns that the function adds. */
	readonly added: Header;
}

export interface ProxyOptions {
	readonly func: ProxyFunction;
	readonly columns: ColumnsDescription;
	/** A stream, a view or a query. */
	readonly source: Table | SelectUnion;
	/** The proxy that the function is put around; `source` is the same as there. */
	readonly inner?: ProxyTable | undefined;
	readonly semantic: StreamSemantic;
	readonly streaming: boolean;
	/** The query aggregates a stream without windows. */
	readonly aggregates?: boolean | undefined;
	readonly args?: ProxyArguments | undefined;
	readonly time?: TimestampExpression | undefined;
	readonly window?: WindowSizes | undefined;
	readonly dedup?: { readonly timeout: number; readonly limit: number } | undefined;
	/** The last key of `changelog` is a version, and rows that come too late are left out. */
	readonly dropLateRows?: boolean | undefined;
}

const union = (names: readonly string[], more: readonly string[]): string[] => [...new Set([...names, ...more])];

/** What `table`, `tumble`, `hop`, `session`, `dedup`, `rowify` and `changelog` make of a stream or a query. */
export class ProxyTable extends Table {
	readonly engine = "ProxyStream";
	readonly options: ProxyOptions;

	constructor(id: TableId, options: ProxyOptions) {
		const { source, columns } = options;
		super(id, { ...(source instanceof Table ? source.metadata : metadataOf(columns)), columns });
		this.options = options;
		const { inner, func } = options;
		if (!inner || order[inner.options.func] < order[func]) return;
		throw new DbError(
			"UNSUPPORTED",
			`Wrap \`${func}\` over \`${inner.options.func}\` is not supported. ` +
				"Use this wrap sequence: changelog -> tumble/hop/session -> rowify -> dedup -> table",
		);
	}

	/** The table that the rows come from, if it is not a query. */
	get sourceTable(): Table | undefined {
		const { source } = this.options;
		return source instanceof Table ? source : undefined;
	}

	override get origin(): Table | SelectUnion {
		const { source } = this.options;
		return source instanceof Table ? source.origin : source;
	}

	get #isView(): boolean {
		return this.sourceTable?.inlineQuery !== undefined;
	}

	override get features(): TableFeatures {
		const {
			subcolumns = false,
			final = false,
			indexForIn = false,
			streaming = false,
			trivialCount = true,
			evenReading = false,
			remote = false,
		} = this.sourceTable?.features ?? {};
		return { subcolumns, final, indexForIn, streaming, trivialCount, evenReading, remote };
	}

	override get virtuals(): readonly NameAndType[] {
		const { inner, semantic, streaming } = this.options;
		if (inner) return inner.virtuals;
		const { sourceTable } = this;
		const virtuals = (streaming ? sourceTable?.virtuals : sourceTable?.historicalVirtuals) ?? [];
		if (!isKeyedStorage(semantic.storage) || virtuals.some(({ name }) => name === deltaColumn)) return virtuals;
		return [...virtuals, { name: deltaColumn, type: types.int8 }];
	}

	override get semantic(): StorageSemantic {
		return this.options.func === "changelog" ? "changelog" : this.options.semantic.storage;
	}

	override get lastSequences(): readonly number[] | undefined {
		const { source } = this.options;
		return this.semantic === "append" && source instanceof Table && !(source instanceof ProxyTable) ? source.lastSequences : undefined;
	}

	override facts(context: QueryContext): StreamFacts {
		const { func, semantic, aggregates } = this.options;
		const streaming = this.#isStreaming(context);
		return { ...(func === "changelog" ? semanticOf("changelog") : semantic), streaming, aggregates: streaming && (aggregates ?? false) };
	}

	#isStreaming(context: QueryContext): boolean {
		return this.options.streaming && context.settings.string("query_mode") !== "table";
	}

	override get proxiesQuery(): boolean {
		return !this.sourceTable || this.#isView;
	}

	override get preferredColumn(): string | undefined {
		return this.sourceTable?.preferredColumn;
	}

	override columnSizes() {
		return this.sourceTable?.columnSizes() ?? new Map();
	}

	override totalRows(settings: QueryContext["settings"]): number | undefined {
		return this.sourceTable?.totalRows(settings);
	}

	override async countRows(settings: QueryContext["settings"]): Promise<number | undefined> {
		return this.sourceTable?.countRows(settings);
	}

	override async totalRowsByPartition(query: SelectQuery, sets: PreparedSets, context: QueryContext): Promise<number | undefined> {
		return this.sourceTable?.totalRowsByPartition(query, sets, context);
	}

	override stage(wanted: Stage, query: SelectQuery, context: QueryContext): Stage {
		// Only `table` changes nothing that other servers would have to know.
		const isPlain = this.options.func === "table" && !this.options.inner;
		return (isPlain && this.sourceTable?.stage(wanted, query, context)) || "fetch_columns";
	}

	/** The proxy of `tumble`, `hop` or `session`: this one or one inside of it. */
	get #windowed(): ProxyTable | undefined {
		if (this.options.window) return this;
		const { inner } = this.options;
		return inner ? inner.#windowed : undefined;
	}

	override get windowKind(): StreamingWindow["kind"] | undefined {
		return this.#windowed?.options.window?.kind;
	}

	override makeWindow(): StreamingWindow | undefined {
		const windowed = this.#windowed;
		return windowed && makeWindow(windowed.options.args!.columns[0]!, windowed.options.window!);
	}

	override get windowColumns(): readonly string[] {
		const windowed = this.#windowed;
		if (!windowed) return [];
		const time = windowed.options.args!.columns[0]!.name;
		return windowed.options.window!.kind === "session" ? [time, sessionStart, sessionEnd] : [time];
	}

	/** `changelog` over a stream with keys: the stream itself makes the changelog. */
	get #sourceTracksChanges(): boolean {
		const { func, semantic } = this.options;
		return func === "changelog" && canTrackChanges(semantic);
	}

	/** Columns that this function needs from the one inside to give `wanted`. */
	#inputs(wanted: readonly string[]): string[] {
		if (this.#sourceTracksChanges) return [...wanted];
		const { args, time } = this.options;
		let inputs = [...wanted];
		if (args) inputs = union(inputs, args.inputs).filter((name) => !args.added.some((column) => column.name === name));
		if (time) inputs = union(inputs, time.inputs).filter((name) => name !== timestampColumn);
		return inputs;
	}

	/** Columns that are read from the stream or the query. */
	#sourceColumns(wanted: readonly string[]): string[] {
		const inputs = this.#inputs(wanted);
		return this.options.inner ? this.options.inner.#sourceColumns(inputs) : inputs;
	}

	override async read(request: ReadRequest): Promise<PlanStep> {
		const { source, func, dropLateRows = false } = this.options;
		const { columns, context, viewQuery } = request;
		const streaming = this.#isStreaming(context);
		const { windowKind } = this;
		if (!streaming && (windowKind === "hop" || windowKind === "session")) {
			throw new DbError("UNSUPPORTED", `${windowKind === "hop" ? "Hop" : "Session"} window can only work with streaming query.`);
		}
		// The function makes a changelog itself if the source does not have one.
		const changes = func === "changelog" ? undefined : request.changes;
		const inner: ReadRequest = {
			...request,
			columns: this.#sourceColumns(columns),
			changes: this.#sourceTracksChanges ? { dropLateRows } : changes,
			streaming: streaming ? request.streaming : undefined,
		};
		if (source instanceof Table) {
			const step = await source.read(this.#isView ? { ...inner, context: this.#contextOf(context, streaming) } : inner);
			return this.#addSteps(step, columns, request);
		}
		const query = cloneNode(viewQuery ?? source);
		if (inner.changes) rewriteAsChangelogQuery(query);
		const options = { depth: 1, isSubquery: true };
		const interpreter = await interpretQuery(query, this.#contextOf(context, streaming), options, inner.columns);
		interpreter.ignoreTotals();
		return this.#addSteps(await interpreter.plan(), columns, request);
	}

	/** Unless `streaming` is set, the streams inside of a query are read as tables. */
	#contextOf(context: QueryContext, streaming: boolean): QueryContext {
		const child = context.child();
		if (!streaming) child.settings.set("query_mode", "table");
		return child;
	}

	#addSteps(source: PlanStep, wanted: readonly string[], request: ReadRequest): PlanStep {
		const { func, inner, args, time, dedup, dropLateRows } = this.options;
		const hybrid = request.context.settings.string("default_hash_table") === "hybrid";
		const step = inner ? inner.#addSteps(source, this.#inputs(wanted), request) : source;
		if (func === "table" || func === "python") return step;
		if (func === "rowify") return new RowifyStep(step);
		if (func === "changelog") {
			if (this.#sourceTracksChanges) return step;
			const keys = args!.columns.map(({ name }) => name);
			const version = dropLateRows ? keys.pop() : undefined;
			const options = { keys, version, lateInsertOverrides: true, hybrid };
			return new ChangelogConvertStep(step, this.#outputHeader(step.header, wanted), options);
		}
		if (func === "dedup") {
			const keys = args!.columns.map(({ name }) => name);
			return new DedupStep(step, this.#outputHeader(step.header, wanted), { actions: args!.actions, keys, hybrid, ...dedup! });
		}
		const seekTo = request.streaming?.seekTo.map(({ text }) => text).join(",") ?? "";
		const timed = time ? new TimestampStep(step, time, !["", "latest", "earliest"].includes(seekTo)) : step;
		return new WindowAssignmentStep(timed, this.#outputHeader(timed.header, wanted), this.makeWindow()!, args!.actions);
	}

	#outputHeader(input: Header, wanted: readonly string[]): Header {
		return wanted.map((name) => {
			const column = input.find((candidate) => candidate.name === name) ?? this.options.args!.added.find((added) => added.name === name);
			if (!column) throw new DbError("LOGICAL_ERROR", `Unknown input column '${name}' of ${this.options.func} step`);
			return { name, type: column.type };
		});
	}
}
