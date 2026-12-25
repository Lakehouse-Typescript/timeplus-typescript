import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { defaultOptions } from "../../interpreter/query.ts";
import {
	collectRequiredColumns,
	inHashOrder,
	missingColumns,
	normalizeQuery,
	optimizeConditions,
	orderForErrors,
} from "../../interpreter/rewrite/index.ts";
import { QueryRewriteContext } from "../../interpreter/rewrite-context.ts";
import { SelectInterpreter } from "../../interpreter/select.ts";
import { call, identifier, walk } from "../../interpreter/tree.ts";
import {
	type AlterCommand,
	backQuote,
	cloneNode,
	type Expression,
	formatExpressions,
	type Partition,
	type SelectQuery,
} from "../../parser/index.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { checkArguments } from "../../processors/steps/expression.ts";
import { ReadNothingStep } from "../../processors/steps/sources.ts";
import { isArray } from "../../types/index.ts";
import { findSubcolumn } from "../../types/subcolumns.ts";
import { identifierOf } from "../describe.ts";
import type { Table, TableId, TableMetadata } from "../table.ts";
import type { MergingRules } from "./merging-rules.ts";
import type { DataPart } from "./part.ts";
import { DerivedTable } from "./part-table.ts";
import type { PartSchema } from "./schema.ts";
import { nestedName } from "./streams.ts";
import { ROW_EXISTS, virtualColumns } from "./virtuals.ts";

/** A command that has to compute rows. `read_column` writes a column anew with the type that it has in the table now. */
export type RowCommand = AlterCommand | { readonly kind: "read_column"; readonly name: string };

const text = (value: string): Expression => ({ kind: "literal", value: { type: "string", value } });

export const nameOf = ({ parts }: { readonly parts: readonly string[] }): string => parts.join(".");

/** Columns that have to be looked at again because others have changed. */
export interface Dependencies {
	readonly indexes: Set<string>;
	/** Needed to know when rows and values expire. */
	readonly ttlExpressions: Set<string>;
	/** They may lose values. */
	readonly ttlTargets: Set<string>;
}

const noDependencies = (): Dependencies => ({ indexes: new Set(), ttlExpressions: new Set(), ttlTargets: new Set() });

/** True for names of parts of a column, such as `a.size0`. */
function hasSubcolumn(columns: Header, name: string): boolean {
	const dot = name.indexOf(".");
	const column = dot > 0 && columns.find((candidate) => candidate.name === name.slice(0, dot));
	return column ? findSubcolumn(column.type, name.slice(dot + 1)) !== undefined : false;
}

type HasIndex = (name: string) => boolean;

const addAll = <T>(to: Set<T>, from: Iterable<T>): void => {
	for (const item of from) to.add(item);
};

/** What depends directly on some columns. */
function dependenciesOf(
	{ columns, indexes = [], ttl, columnTtl }: TableMetadata,
	changed: ReadonlySet<string>,
	withTargets: boolean,
	hasIndex: HasIndex,
): Dependencies {
	const result = noDependencies();
	const add = (names: readonly string[], to: Set<string>): boolean => {
		if (!names.some((name) => changed.has(name))) return false;
		addAll(to, names);
		return true;
	};
	for (const { name, actions } of indexes) if (hasIndex(name)) add(actions.requiredNames, result.indexes);
	for (const { actions } of [...(ttl?.rows ? [ttl.rows] : []), ...(ttl?.rowsWhere ?? []), ...(ttl?.groupBy ?? [])]) {
		if (!add(actions.requiredNames, result.ttlExpressions) || !withTargets) continue;
		for (const { name } of columns.physical) result.ttlTargets.add(name);
	}
	for (const { actions } of [...(ttl?.recompression ?? []), ...(ttl?.moves ?? [])]) add(actions.requiredNames, result.ttlExpressions);
	for (const [name, { actions }] of columnTtl ?? []) {
		if (add(actions.requiredNames, result.ttlExpressions) && withTargets) result.ttlTargets.add(name);
	}
	return result;
}

/** All that depends on some columns, also in several steps. */
function allDependencies(metadata: TableMetadata, changed: ReadonlySet<string>, hasIndex: HasIndex): Dependencies {
	const all = noDependencies();
	for (let next = changed; next.size > 0; ) {
		const found = dependenciesOf(metadata, next, true, hasIndex);
		next = new Set([...found.ttlTargets].filter((name) => !all.ttlTargets.has(name)));
		addAll(all.indexes, found.indexes);
		addAll(all.ttlExpressions, found.ttlExpressions);
		addAll(all.ttlTargets, found.ttlTargets);
	}
	return all;
}

/** Leaves some of the rows, and gives some columns new values that are made of the old ones. */
class Stage {
	readonly filters: Expression[] = [];
	readonly updates = new Map<string, Expression>();
	/** Columns that there are afterwards. */
	readonly output = new Set<string>();

	clone(): Stage {
		const copy = new Stage();
		copy.filters.push(...this.filters);
		for (const [name, expression] of this.updates) copy.updates.set(name, expression);
		return copy;
	}

	query(order: readonly string[]): SelectQuery {
		const names = [...order.filter((name) => this.output.has(name)), ...[...this.output].filter((name) => !order.includes(name))];
		const select = names.map((name) => ({ ...cloneNode(this.updates.get(name) ?? identifier(name)), alias: name }));
		if (select.length === 0) select.push({ kind: "literal", value: { type: "uint64", value: 0n }, alias: "0" });
		const [first, ...others] = this.filters.map(cloneNode);
		return { kind: "select", select, ...(first && { where: others.length > 0 ? call("and", first, ...others) : first }) };
	}
}

export interface MutationPlanOptions {
	readonly id: TableId;
	readonly schema: PartSchema;
	readonly rules: MergingRules;
	readonly context: QueryContext;
	/** The part that is changed. Without one the commands are only checked. */
	readonly part?: DataPart | undefined;
	readonly partitionId: (partition: Partition) => string;
}

/** The condition of a command together with its partition. */
export function conditionOf(command: AlterCommand, partitionId: (partition: Partition) => string): Expression | undefined {
	const where = "where" in command ? cloneNode(command.where) : undefined;
	const partition = "partition" in command ? (command.partition as Partition | undefined) : undefined;
	if (!partition) return where;
	const inPartition = call("equals", identifier("_partition_id"), text(partitionId(partition)));
	return where ? call("and", where, inPartition) : inPartition;
}

/** Works out how commands change the rows of a part: as a chain of queries, each of which reads what the one before it gives. */
export class MutationPlan {
	readonly #options: MutationPlanOptions;
	readonly #stages: Stage[] = [];
	/** Physical columns, and the one that says which rows are deleted if the part has it. */
	readonly #columns: readonly string[];
	#needed = noDependencies();
	#onlyIndexes = true;
	#written: ReadonlySet<string> | undefined;
	/** Indexes that have to be made anew. */
	readonly indexes = new Set<string>();

	private constructor(options: MutationPlanOptions) {
		const { schema, part } = options;
		this.#options = options;
		this.#columns = [...schema.metadata.columns.physical.map(({ name }) => name), ...(part?.hasDeletedRows ? [ROW_EXISTS] : [])];
	}

	static async create(commands: readonly RowCommand[], options: MutationPlanOptions): Promise<MutationPlan> {
		const plan = new MutationPlan({ ...options, context: contextFor(options.context) });
		await plan.#prepare(commands);
		return plan;
	}

	/** Columns that are written anew, in the order of the table. */
	get written(): readonly string[] {
		if (this.#onlyIndexes) return [];
		const written = this.#written ?? this.#stages.at(-1)!.output;
		return [...this.#columns.filter((name) => written.has(name)), ...[...written].filter((name) => !this.#columns.includes(name))];
	}

	/** No column of the part stays as it is. */
	get writesAll(): boolean {
		const { output } = this.#stages.at(-1)!;
		return this.#options.schema.metadata.columns.physical.every(({ name }) => output.has(name));
	}

	get removesRows(): boolean {
		return this.#stages.some(({ filters }) => filters.length > 0);
	}

	/** Whether values can expire now, or whether it is only looked up when they will. */
	get ttl(): "apply" | "calculate" | undefined {
		const { ttlTargets, ttlExpressions } = this.#needed;
		if (ttlTargets.size > 0) return "apply";
		return ttlExpressions.size > 0 ? "calculate" : undefined;
	}

	#filterStage(): Stage {
		const last = this.#stages.at(-1);
		if (last && last.updates.size === 0) return last;
		const stage = new Stage();
		this.#stages.push(stage);
		return stage;
	}

	/** The first stage only reads and filters. */
	#updateStage(): Stage {
		const stage = this.#filterStage();
		if (this.#stages.length > 1) return stage;
		this.#stages.push(new Stage());
		return this.#stages.at(-1)!;
	}

	async #prepare(commands: readonly RowCommand[]): Promise<void> {
		const { schema, part, partitionId } = this.#options;
		const { metadata } = schema;
		const { columns } = metadata;
		const updated = new Set(
			commands.flatMap((command) => (command.kind === "update" ? command.assignments.map(({ column }) => column) : [])),
		);
		const affected = this.#affectedColumns(updated);
		const hasIndex: HasIndex = (name) => part !== undefined && (part.has(`skp_idx_${name}.idx`) || part.has(`skp_idx_${name}.idx2`));
		this.#needed = allDependencies(metadata, updated, hasIndex);

		for (const command of commands) {
			if (command.kind !== "materialize_index" && command.kind !== "drop_index" && command.kind !== "clear_index")
				this.#onlyIndexes = false;
			switch (command.kind) {
				case "delete":
					this.#filterStage().filters.push(call("is_zero_or_null", conditionOf(command, partitionId)!));
					break;
				case "update":
					this.#update(command, affected);
					break;
				case "materialize_column": {
					const { name, type, defaultExpression } = columns.get(nameOf(command.name)) ?? this.#unknownColumn(nameOf(command.name));
					if (!defaultExpression) {
						throw new DbError("BAD_ARGUMENTS", `Cannot materialize column \`${name}\` because it doesn't have default expression`);
					}
					this.#updateStage().updates.set(name, call("_cast", cloneNode(defaultExpression), text(type.name)));
					break;
				}
				case "read_column":
					this.#updateStage().updates.set(command.name, identifier(command.name));
					break;
				case "materialize_index": {
					const name = nameOf(command.name);
					const index = metadata.indexes?.find((candidate) => candidate.name === name);
					if (!index) throw new DbError("BAD_ARGUMENTS", `Unknown index: ${name}`);
					if (hasIndex(name)) break;
					addAll(this.#needed.indexes, index.actions.requiredNames);
					this.indexes.add(name);
					break;
				}
				case "drop_index":
				case "clear_index":
					this.indexes.delete(nameOf(command.name));
					break;
				case "materialize_ttl":
					this.#materializeTtl(!commands.some(({ kind }) => kind === "update" || kind === "delete"), hasIndex);
					break;
				default:
					throw new DbError("UNKNOWN_MUTATION_COMMAND", `Unknown mutation command type: ${command.kind}`);
			}
		}

		const { ttlTargets, ttlExpressions, indexes } = this.#needed;
		if (ttlTargets.size > 0) {
			const { updates } = this.#updateStage();
			for (const name of ttlTargets) if (!updates.has(name)) updates.set(name, identifier(name));
		}
		for (const { name, actions } of metadata.indexes ?? []) {
			const isChanged = actions.requiredNames.some((column) => updated.has(column) || ttlTargets.has(column));
			// Rows move to other granules when some are removed.
			if (hasIndex(name) && (isChanged || this.removesRows)) this.indexes.add(name);
		}
		if (indexes.size + ttlExpressions.size > 0) {
			if (this.#stages.length > 0) {
				const copies = this.#stages.map((stage) => stage.clone());
				await this.#findColumns(copies);
				this.#written = copies.at(-1)!.output;
			}
			const stage = new Stage();
			for (const name of new Set([...indexes, ...ttlExpressions])) stage.updates.set(name, identifier(name));
			this.#stages.push(stage);
		}
		if (this.#stages.length === 0) this.#stages.push(new Stage());
		await this.#findColumns(this.#stages);
	}

	#unknownColumn(name: string): never {
		throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `There is no column ${name} in stream`);
	}

	/** Finds the `MATERIALIZED` columns that are made out of columns that change, and checks that all of them may change. */
	#affectedColumns(updated: ReadonlySet<string>): ReadonlyMap<string, readonly string[]> {
		const affected = new Map<string, string[]>();
		if (updated.size === 0) return affected;
		for (const name of updated) {
			if (name === ROW_EXISTS || this.#columns.includes(name)) continue;
			throw new DbError("THERE_IS_NO_COLUMN", `Column ${name} is updated but not requested to read`);
		}
		const { schema, rules } = this.#options;
		const { columns, partitionKey, sortingKey } = schema.metadata;
		for (const { name, defaultExpression } of columns.materialized) {
			for (const needed of collectRequiredColumns(defaultExpression!).names) {
				if (updated.has(needed)) affected.set(needed, [...(affected.get(needed) ?? []), name]);
			}
		}
		const keys = new Set([...(partitionKey?.actions.requiredNames ?? []), ...(sortingKey?.actions.requiredNames ?? [])]);
		for (const name of [rules.sign, rules.version]) if (name) keys.add(name);
		const forbidden = (message: string): DbError => new DbError("CANNOT_UPDATE_COLUMN", message);
		for (const name of inHashOrder(updated)) {
			const kind = name === ROW_EXISTS ? undefined : columns.get(name)?.defaultKind;
			if (kind === "materialized") throw forbidden(`Cannot UPDATE materialized column ${backQuote(name)}`);
			if (keys.has(name)) throw forbidden(`Cannot UPDATE key column ${backQuote(name)}`);
			for (const other of affected.get(name) ?? []) {
				if (!keys.has(other)) continue;
				throw forbidden(
					`Updated column ${backQuote(name)} affects MATERIALIZED column ${backQuote(other)}, which is a key column. Cannot UPDATE it.`,
				);
			}
		}
		return affected;
	}

	#update(command: Extract<AlterCommand, { kind: "update" }>, affected: ReadonlyMap<string, readonly string[]>): void {
		const { schema, partitionId } = this.#options;
		const { columns } = schema.metadata;
		const { updates } = this.#updateStage();
		const values = new Map(command.assignments.map(({ column, expression }) => [column, expression]));
		for (const [name, value] of values) {
			const type = columns.get(name)?.type.name ?? "uint8";
			let condition = conditionOf(command, partitionId)!;
			const nested = this.#nestedValues(name, values);
			if (nested && nested.length > 1) {
				condition = call("and", condition, call("validate_nested_array_sizes", cloneNode(condition), ...nested.map(cloneNode)));
			}
			const updated = call("if", condition, call("_cast", cloneNode(value), text(type)), identifier(name));
			updates.set(name, call("_cast", updated, text(type)));
		}
		if (![...values.keys()].some((name) => affected.has(name))) return;
		const stage = new Stage();
		for (const { name, type, defaultExpression } of columns.materialized) {
			stage.updates.set(name, call("_cast", cloneNode(defaultExpression!), text(type.name)));
		}
		this.#stages.push(stage);
	}

	/** Arrays that must have the same length as the new value of a column inside of a nested one. */
	#nestedValues(name: string, values: ReadonlyMap<string, Expression>): Expression[] | undefined {
		const { columns } = this.#options.schema.metadata;
		const type = columns.get(name)?.type;
		if (!type || !isArray(type) || nestedName(name) === name) return undefined;
		const siblings = columns.physical.filter(
			(column) => isArray(column.type) && nestedName(column.name) === nestedName(name) && nestedName(column.name) !== column.name,
		);
		// If all of them get new values, those are compared with each other, or else with the value from before.
		if (siblings.every((column) => values.has(column.name))) return siblings.map((column) => values.get(column.name)!);
		return [values.get(name)!, identifier(name)];
	}

	#materializeTtl(alone: boolean, hasIndex: HasIndex): void {
		const { schema } = this.#options;
		const { metadata, settings } = schema;
		const { ttl, columnTtl } = metadata;
		const all = new Set(this.#columns);
		const needed = this.#needed;
		if (alone && settings.bool("materialize_ttl_recalculate_only")) {
			addAll(needed.ttlExpressions, dependenciesOf(metadata, all, false, hasIndex).ttlExpressions);
		} else if (ttl && (ttl.rows || ttl.rowsWhere.length + ttl.groupBy.length > 0)) addAll(needed.ttlTargets, all);
		else {
			const own = new Set(columnTtl?.keys());
			addAll(needed.ttlTargets, own);
			addAll(needed.ttlExpressions, allDependencies(metadata, all, hasIndex).ttlExpressions);
			addAll(needed.indexes, dependenciesOf(metadata, own, true, hasIndex).indexes);
		}
		if (needed.indexes.size + needed.ttlExpressions.size + needed.ttlTargets.size === 0) needed.ttlExpressions.add(this.#columns[0]!);
	}

	async #select(stage: Stage, table: Table, onlyAnalyze: boolean): Promise<SelectInterpreter> {
		const query = stage.query(this.#columns);
		for (const expression of [...query.select, ...(query.where ? [query.where] : [])]) {
			walk(expression, (node) => {
				if (node.kind === "function" && node.name === "array_join") {
					throw new DbError("UNEXPECTED_EXPRESSION", "arrayJoin is not allowed in mutations");
				}
			});
		}
		const options = { ...defaultOptions, onlyAnalyze, ignoreLimits: true, limitSettingsDone: true };
		return SelectInterpreter.create(query, this.#options.context, options, { table });
	}

	/** Throws if a stage names something else than the columns that are stored: those of `ALIAS` are not there either. */
	#checkNames({ filters, updates, output }: Stage, isFiltered: boolean, table: Table): void {
		const { context, schema } = this.#options;
		const { physical } = schema.metadata.columns;
		const stored = [...physical.map(({ name }) => name), ...table.virtuals.map(({ name }) => name)];
		const known = new Set(stored);
		const rewriting = new QueryRewriteContext(context);
		const prepare = (expression: Expression): Expression => {
			const { query, aliases } = normalizeQuery(cloneNode(expression), known, rewriting);
			return optimizeConditions(query, aliases, rewriting);
		};
		const isMissing = (name: string): boolean => !known.has(name) && !hasSubcolumn(physical, name);
		const used = [...filters, ...updates.values()].map((expression) => collectRequiredColumns(prepare(expression)).names);
		if (![output, ...used].some((names) => [...names].some(isMissing))) return;

		const outputs = inHashOrder(isFiltered ? [...output, ...stored] : output);
		const values = inHashOrder(updates.keys()).map((name) => updates.get(name)!);
		const all = [...filters, ...values].map(prepare);
		const names = [...all.flatMap((expression) => [...collectRequiredColumns(expression).names]), ...outputs];
		const text = formatExpressions([...all, ...outputs.map(identifierOf)]);
		throw missingColumns(orderForErrors(names, isMissing), text, table, true);
	}

	/** Finds out what each stage has to give: what it changes, and what the stages after it need. */
	async #findColumns(stages: readonly Stage[]): Promise<void> {
		const { id, schema } = this.#options;
		stages.forEach(({ filters, updates, output }, i) => {
			if (filters.length > 0) addAll(output, this.#columns);
			else if (i > 0) addAll(output, stages[i - 1]!.output);
			addAll(output, inHashOrder(updates.keys()));
		});
		const table = new DerivedTable(id, schema);
		let isFiltered = false;
		for (let i = stages.length - 1; i >= 0; i--) {
			isFiltered ||= stages[i]!.filters.length > 0;
			this.#checkNames(stages[i]!, isFiltered, table);
			const { prepared } = await this.#select(stages[i]!, table, true);
			if (i > 0) for (const { name } of prepared.reading.columns) stages[i - 1]!.output.add(name);
		}
	}

	/** Throws if types do not fit. A mutation that has started would try the same again and again. */
	async check(): Promise<void> {
		const { id, schema } = this.#options;
		const { physical } = schema.metadata.columns;
		const none = new ReadNothingStep([...physical.map(({ name, type }) => ({ name, type })), ...virtualColumns(schema)]);
		checkArguments(await this.steps(new DerivedTable(id, schema, none), true));
	}

	/** The steps that read a table and change its rows. */
	async steps(table: Table, onlyAnalyze = false): Promise<PlanStep> {
		const { id, schema } = this.#options;
		let source = table;
		let plan: PlanStep | undefined;
		for (const stage of this.#stages) {
			plan = await (await this.#select(stage, source, onlyAnalyze)).plan();
			source = new DerivedTable(id, schema, plan);
		}
		return plan!;
	}
}

/** Rows have to come in their order, and settings that would forbid the queries are not meant for them. */
export function contextFor(context: QueryContext, withDeleted = true): QueryContext {
	const inner = context.child();
	const changes: Record<string, string> = {
		max_threads: "1",
		max_streams_to_max_threads_ratio: "1",
		max_streams_for_merge_tree_reading: "0",
		allow_asynchronous_read_from_io_pool_for_merge_tree: "0",
		force_index_by_date: "0",
		force_primary_key: "0",
		use_index_for_in_with_subqueries_max_values: "100000",
		apply_deleted_mask: withDeleted ? "0" : "1",
		// New values are made of old ones, although they have the same names.
		prefer_column_name_to_alias: "1",
	};
	for (const [name, value] of Object.entries(changes)) inner.settings.set(name, value);
	return inner;
}

/** Limits that could end a query with only some of its rows. The others would be lost. */
const limits = [
	"max_rows_to_read",
	"max_bytes_to_read",
	"max_rows_to_read_leaf",
	"max_bytes_to_read_leaf",
	"max_execution_time",
	"min_execution_speed",
	"min_execution_speed_bytes",
];

/** For the run of a plan with {@link contextFor}. */
export function runningContextFor(context: QueryContext, withDeleted = true): QueryContext {
	const inner = contextFor(context, withDeleted);
	for (const name of limits) inner.settings.set(name, "0");
	return inner;
}
