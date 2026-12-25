import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { TableExpression } from "../parser/ast.ts";
import type { JoinDescription } from "../processors/descriptions.ts";
import { checkAsofKey, type JoinSide } from "../processors/join/join.ts";
import type { PlanStep } from "../processors/plan.ts";
import type { PlanRun } from "../processors/run.ts";
import {
	CreateSetAndFilterOnTheFlyStep,
	ExpressionStep,
	FilledJoinStep,
	type JoinAlgorithm as JoinImplementation,
	JoinStep,
	SortingStep,
	TransferStep,
	sortingSettings,
} from "../processors/steps/index.ts";
import type { StreamFacts } from "../storage/table.ts";
import { DirectCrossStep, TableSnapshot } from "../streaming/join/direct-cross.ts";
import { EnrichingJoinStep, StreamingJoinStep } from "../streaming/join/step.ts";
import { ActionsDag } from "./actions.ts";
import type { QueryContext } from "./context.ts";
import { checkDeterministic } from "./deterministic.ts";
import type { SelectOptions } from "./query.ts";
import { resolveExpressions } from "./resolve.ts";
import type { RewriteContext } from "./rewrite/index.ts";
import type { SeekPoint } from "./rewrite/seek.ts";
import { semanticOf } from "./rewrite/semantic.ts";
import { startPlan } from "./run-query.ts";
import { checkStreamJoin } from "./stream-join.ts";
import { interpretSubquery, withTypesOf } from "./subquery.ts";
import type { JoinAlgorithm, TableJoin } from "./table-join.ts";
import { TransferredRows, transferLimits } from "./transferred-rows.ts";

const supportsMerge = ({ kind, strictness, clauses }: TableJoin): boolean => {
	if (clauses.length !== 1 || kind === "cross" || kind === "comma") return false;
	return strictness === "all" || ((kind === "inner" || kind === "left") && (strictness === "any" || strictness === "semi"));
};

const supportsSorting = (join: TableJoin): boolean => {
	const [clause] = join.clauses;
	if (join.clauses.length !== 1 || join.isSpecial || (join.using && join.useNulls)) return false;
	return !clause!.leftCondition && !clause!.rightCondition;
};

const supportsGrace = ({ kind, strictness, clauses }: TableJoin): boolean =>
	strictness !== "asof" && kind !== "cross" && kind !== "comma" && clauses.length === 1;

/** The first algorithm of `join_algorithm` that can do the join. `direct` says whether the right side can be asked for keys. */
function chooseAlgorithm(join: TableJoin, direct: () => "DirectKeyValueJoin" | undefined): JoinImplementation {
	const byName: Record<JoinAlgorithm, () => JoinImplementation | undefined> = {
		direct,
		default: () => direct() ?? "HashJoin",
		hash: () => "HashJoin",
		parallel_hash: () => (join.allowsParallelHash ? "ConcurrentHashJoin" : "HashJoin"),
		partial_merge: () => (supportsMerge(join) ? "PartialMergeJoin" : undefined),
		prefer_partial_merge: () => {
			if (supportsMerge(join)) return "PartialMergeJoin";
			return join.allowsParallelHash ? "ConcurrentHashJoin" : "HashJoin";
		},
		full_sorting_merge: () => (supportsSorting(join) ? "FullSortingMergeJoin" : undefined),
		grace_hash: () => (supportsGrace(join) ? "GraceHashJoin" : undefined),
		auto: () => (supportsMerge(join) ? "JoinSwitcher" : undefined),
	};
	for (const name of join.algorithms) {
		const found = byName[name]();
		if (found) return found;
	}
	throw unsupported(join);
}

const unsupported = (join: TableJoin): DbError =>
	new DbError(
		"NOT_IMPLEMENTED",
		`Can't execute any of specified join algorithms (${join.algorithms.join(", ").toUpperCase()}) for this strictness/kind and right storage type. ` +
			"If it is direct join, make sure there is an existing primary index or secondary index which can service the direct lookup for the join column",
	);

/** Rows are only sorted on disk if it is known how many may stay in memory. */
function checkMergeLimits({ limits }: TableJoin, settings: Settings): void {
	if (settings.number("join_on_disk_max_files_to_merge") < 2) {
		throw new DbError("PARAMETER_OUT_OF_BOUND", "max_files_to_merge cannot be less than 2");
	}
	if (limits.maxRows > 0 || limits.maxBytes > 0 || settings.number("default_max_bytes_in_join") > 0) return;
	throw new DbError(
		"PARAMETER_OUT_OF_BOUND",
		"No limit for MergeJoin (max_rows_in_join, max_bytes_in_join or default_max_bytes_in_join have to be set)",
	);
}

const appendFacts: StreamFacts = { ...semanticOf("append"), aggregates: false };

const plain = (header: Header): Header => header.map(({ name, type }) => ({ name, type }));

/** The right side of a join, and the way in which it is joined. */
export class JoinPlan {
	readonly #join: TableJoin;
	readonly #context: QueryContext;
	readonly #streaming: boolean;
	#right: PlanStep | undefined;
	#filled: { side: JoinSide; description: JoinDescription; algorithm: JoinImplementation } | undefined;
	#algorithm: JoinImplementation = "HashJoin";
	#columns: readonly string[] = [];
	#left: Header = [];
	/** Starts reading all rows that a stream on the right has now. */
	#snapshot: (() => Promise<PlanRun>) | undefined;

	private constructor(join: TableJoin, context: QueryContext, streaming: boolean) {
		this.#join = join;
		this.#context = context;
		this.#streaming = streaming;
	}

	/** Plans the right side. `streaming` tells whether the left side never ends, and `seekTo` where a stream on the right is read from. */
	static async create(
		join: TableJoin,
		right: TableExpression,
		context: QueryContext,
		rewriteContext: RewriteContext,
		options: SelectOptions,
		streaming: boolean,
		seekTo: SeekPoint | undefined,
	): Promise<JoinPlan> {
		const plan = new JoinPlan(join, context, streaming);
		const reading = await plan.#readRight(right, context, rewriteContext, options, seekTo);
		if (!reading) return plan;
		plan.#right = reading;
		plan.#snapshot = async () => {
			const historical = context.child();
			historical.settings.set("query_mode", "table");
			historical.settings.set("seek_to", "");
			// Such a snapshot is read with one thread, the oldest part first.
			historical.settings.set("max_threads", "1");
			let step = (await plan.#readRight(right, historical, rewriteContext, options, undefined))!;
			const { right: converting } = join.convertingActions(plan.#left, step.header, historical);
			if (converting) step = new ExpressionStep(step, converting, "Convert joined columns");
			return startPlan(step, historical);
		};
		return plan;
	}

	/** The plan that reads the right side, unless that is a table with the engine `Join`. */
	async #readRight(
		right: TableExpression,
		context: QueryContext,
		rewriteContext: RewriteContext,
		options: SelectOptions,
		seekTo: SeekPoint | undefined,
	): Promise<PlanStep | undefined> {
		const join = this.#join;
		const computed = await resolveExpressions(join.rightExpressions, join.joinedColumns, context, rewriteContext, { aliases: true });
		const required = join.requiredColumns(new Set(computed.actions.names), computed.actions.requiredNames);
		const names = required.map(([name]) => name);
		this.#columns = names;
		if (join.joinTable) return undefined;

		const interpreter = await interpretSubquery(right, context, names, { ...options, withAllColumns: true, ignoreAlias: false }, seekTo);
		const { facts } = interpreter;
		if (facts.streaming && facts.changelog) {
			checkDeterministic(interpreter, names, "The joined right subquery with changelog data stream");
		}
		const source = await interpreter.plan();
		const rename = new ActionsDag(context, plain(interpreter.header));
		for (const [name, alias] of required) {
			const position = name === alias ? -1 : interpreter.header.findIndex((column) => column.name === name);
			if (position >= 0) rename.outputs[position] = rename.addAlias(rename.inputs[position]!, alias);
		}
		const limits = transferLimits(context.settings);
		const isLimited = join.isGlobal && (limits.maxRows > 0 || limits.maxBytes > 0);
		const taken = isLimited ? new TransferStep(source, () => new TransferredRows(source.header, limits)) : source;
		const renamed = new ExpressionStep(taken, rename, "Rename joined columns");
		return new ExpressionStep(withTypesOf(renamed, join.joinedColumns, context), computed.actions, "Joined actions");
	}

	/** Brings both sides to the same types of keys, and chooses the algorithm. Gives what has to be done on the left side. */
	convert(left: Header): ActionsDag | undefined {
		const join = this.#join;
		const context = this.#context;
		this.#left = left;
		if (join.joinTable) {
			const columns = Array.from(join.joinTable.metadata.columns.physical, ({ name, type }) => ({ name, type }));
			const { left: converting } = join.convertingActions(left, columns, context);
			this.#fill(join.joinTable, "HashJoin");
			return converting;
		}
		const right = this.#right!;
		const converting = join.convertingActions(left, right.header, context);
		if (converting.right) this.#right = new ExpressionStep(right, converting.right, "Convert joined columns");
		if (right.streaming && !this.#streaming) {
			throw new DbError("NOT_IMPLEMENTED", "Table to stream join is currently not supported. Use Stream to table join instead");
		}
		if (join.strictness === "latest" && !right.streaming) {
			throw new DbError("UNSUPPORTED", "LATEST JOINs are only supported in streaming joins");
		}
		this.#algorithm = this.#chooseAlgorithm();
		return converting.left;
	}

	#chooseAlgorithm(): JoinImplementation {
		const join = this.#join;
		const { settings } = this.#context;
		const askForKeys = () =>
			join.keyValueTable && this.#fill(join.keyValueTable, "DirectKeyValueJoin") ? "DirectKeyValueJoin" : undefined;
		if (this.joinsStreams) {
			if (join.crossTable) return "DirectCrossJoin";
			const usesHash = join.algorithms.some((name) => name === "default" || name === "hash" || name === "parallel_hash");
			if (!usesHash || join.kind === "cross" || join.kind === "comma") throw unsupported(join);
			const [left, right] = join.tables;
			checkStreamJoin(join, left!.facts!, right!.facts!);
			return "HashJoin";
		}
		const algorithm = chooseAlgorithm(join, askForKeys);
		if (algorithm === "PartialMergeJoin") checkMergeLimits(join, settings);
		else if (algorithm === "GraceHashJoin") {
			if (settings.number("grace_hash_join_max_buckets") === 0) throw new DbError("LOGICAL_ERROR", "No buckets created");
		} else if (algorithm === "HashJoin" || algorithm === "ConcurrentHashJoin") {
			const isHybrid = this.#streaming && settings.string("default_hash_join") === "hybrid" && join.clauses.length === 1;
			if (isHybrid) {
				checkStreamJoin(join, appendFacts, appendFacts);
				return algorithm === "HashJoin" ? "HybridHashJoin" : "ConcurrentHybridHashJoin";
			}
			if (join.isRange) throw new DbError("NOT_IMPLEMENTED", "Range join is not supported in table or stream to table join");
			if (join.strictness === "asof") checkAsofKey(this.#right!.header, join.describe(this.#right!.header, false));
		}
		return algorithm;
	}

	/** Takes the rows that the table keeps by key. False if it cannot be used for this join. */
	#fill(table: NonNullable<TableJoin["joinTable"]>, algorithm: JoinImplementation): boolean {
		const answer = table.joinSide?.({ join: this.#join, columns: this.#columns, context: this.#context });
		if (answer) this.#filled = { ...answer, algorithm };
		else if (algorithm === "HashJoin") throw new DbError("LOGICAL_ERROR", `Storage ${table.engine} cannot be joined`);
		return answer !== undefined;
	}

	/** Both sides never end, so that rows of both are kept to be joined with later ones. */
	get joinsStreams(): boolean {
		return this.#right?.streaming ?? false;
	}

	/** Puts the join on top of the left side. */
	addTo(left: PlanStep): PlanStep {
		if (this.#filled) {
			const { side, description, algorithm } = this.#filled;
			return new FilledJoinStep(left, side, description, algorithm, "JOIN");
		}
		const { settings } = this.#context;
		const description = this.#join.describe(this.#right!.header, this.#algorithm === "FullSortingMergeJoin");
		let right = this.#right!;
		if (this.#algorithm === "DirectCrossJoin") {
			const snapshot = new TableSnapshot(this.#join.crossTable!, this.#snapshot!, settings.bool("enable_direct_cross_join_cache"));
			return new DirectCrossStep(left, right.header, description, snapshot);
		}
		let sorted = left;
		if (this.#algorithm === "FullSortingMergeJoin") {
			const { leftKeys, rightKeys } = description.clauses[0]!;
			const mostKeys = settings.number("max_rows_in_set_to_optimize_join");
			const { kind } = description;
			if (mostKeys > 0 && kind !== "full") {
				const leftFilter = new CreateSetAndFilterOnTheFlyStep(left, leftKeys, mostKeys, "Left");
				const rightFilter = new CreateSetAndFilterOnTheFlyStep(right, rightKeys, mostKeys, "Right");
				if (kind !== "right") rightFilter.filterBy(leftFilter);
				if (kind !== "left") leftFilter.filterBy(rightFilter);
				sorted = leftFilter;
				right = rightFilter;
			}
			sorted = sortByKeys(sorted, leftKeys, "Left", settings);
			right = sortByKeys(right, rightKeys, "Right", settings);
		}
		const { emitChangelog, tables, isRange, range, lag, alignment, allowsParallelHash } = this.#join;
		const streaming = {
			range: isRange ? range : undefined,
			versions: settings.number("keep_versions"),
			maxBytes: settings.number("join_max_buffered_bytes"),
		};
		if (this.joinsStreams) {
			return new StreamingJoinStep(left, right, description, {
				...streaming,
				changelog: emitChangelog,
				left: tables[0]!.facts!,
				right: tables[1]!.facts!,
				alignment: lag === 0 ? undefined : { lag, ...alignment, quietAfter: settings.number("join_quiesce_threshold_ms") },
				hybrid: settings.string("default_hash_join") === "hybrid",
				lanes: allowsParallelHash ? settings.number("max_threads") : 1,
			});
		}
		if (this.#algorithm === "HybridHashJoin" || this.#algorithm === "ConcurrentHybridHashJoin") {
			const options = { ...streaming, changelog: false, left: appendFacts, right: appendFacts, hybrid: true, withTable: true };
			const lanes = this.#algorithm === "HybridHashJoin" ? 1 : settings.number("max_threads");
			return new EnrichingJoinStep(left, right, description, options, lanes);
		}
		return new JoinStep(sorted, right, description, {
			algorithm: this.#algorithm,
			maxThreads: settings.number("max_threads"),
		});
	}
}

function sortByKeys(input: PlanStep, keys: readonly string[], side: "Left" | "Right", settings: Settings): PlanStep {
	const order = keys.map((name) => ({ name, direction: 1, nullsDirection: 1 }) as const);
	return new SortingStep(input, order, 0, sortingSettings(settings), `Sort ${side} before JOIN`);
}
