import type { Header, NameAndType } from "../common/block.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { FunctionContext } from "../functions/function.ts";
import type { Expression, FunctionCall } from "../parser/ast.ts";
import { aliasOrColumnName, columnName } from "../parser/index.ts";
import type { AsofInequality, JoinClause, JoinDescription, JoinKind, JoinStrictness, SizeLimits } from "../processors/descriptions.ts";
import type { Table } from "../storage/table.ts";
import { type DataType, getLeastSupertype, makeNullableSafe, removeLowCardinality, removeNullable, types } from "../types/index.ts";
import { ActionsDag } from "./actions.ts";
import { castFunction } from "./cast.ts";
import type { TableColumns } from "./tables.ts";

export type JoinAlgorithm =
	"default" | "auto" | "hash" | "partial_merge" | "prefer_partial_merge" | "parallel_hash" | "direct" | "full_sorting_merge" | "grace_hash";

const algorithms: ReadonlySet<string> = new Set<JoinAlgorithm>([
	"default",
	"auto",
	"hash",
	"partial_merge",
	"prefer_partial_merge",
	"parallel_hash",
	"direct",
	"full_sorting_merge",
	"grace_hash",
]);

export function joinAlgorithms(settings: Settings): JoinAlgorithm[] {
	return settings
		.string("join_algorithm")
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name !== "")
		.map((name) => {
			if (algorithms.has(name)) return name as JoinAlgorithm;
			const names = [...algorithms].map((known) => `'${known}'`).join(", ");
			throw new DbError("UNKNOWN_JOIN", `Unexpected value of JoinAlgorithm: '${name}'. Must be one of [${names}]`);
		});
}

/** How far apart two rows can be in time or number and still match, for joins such as `… AND date_diff_within(2m, a.t, b.t)`. */
export interface JoinRange {
	/** `interval` bounds are in seconds. */
	type: "none" | "interval" | "integer";
	lower: number;
	upper: number;
	lowerInequality: AsofInequality;
	upperInequality: AsofInequality;
	/** Old ranges are dropped beyond this number; 0 means none. */
	maxBuckets: number;
}

interface Clause {
	leftKeys: string[];
	rightKeys: string[];
	leftCondition?: Expression;
	rightCondition?: Expression;
}

function sameUpToNullable(left: DataType, right: DataType): boolean {
	return removeNullable(removeLowCardinality(left)).equals(removeNullable(removeLowCardinality(right)));
}

/** What has been found out about the join of a query: its keys, and which columns of the right side are asked for under which name. */
export class TableJoin {
	kind: JoinKind = "inner";
	strictness: JoinStrictness = "unspecified";
	/** The keys are given by `USING`. */
	using = false;
	/** They are given by `ON`. */
	on = false;
	readonly clauses: Clause[] = [];
	asofInequality: AsofInequality | "range" = "greater_or_equals";
	readonly range: JoinRange = {
		type: "none",
		lower: 0,
		upper: 0,
		lowerInequality: "greater_or_equals",
		upperInequality: "less_or_equals",
		maxBuckets: 0,
	};
	/** Milliseconds by which the left stream waits for the right one; negative if it is the other way round. */
	lag = 0;
	/** Columns that {@link lag} goes by, instead of the time of arrival. */
	alignment: { left: string; right: string } | undefined;
	/** The result has `_tp_delta`. */
	emitChangelog = false;
	/** All columns that the right side can give, under the names that they have in the query. */
	joinedColumns: NameAndType[] = [];
	/** Those of them that the query asks for. */
	readonly addedColumns: NameAndType[] = [];
	/** The two sides; the semantics matter for joins of streams. */
	tables: readonly TableColumns[] = [];
	/** The right side is a table with the engine `Join`. */
	joinTable: Table | undefined;
	/** The right side can be asked for single keys, as a dictionary. */
	keyValueTable: Table | undefined;
	/** Dictionary to look in with ranges. */
	rightTableName = "";
	/** The left side is on other servers, and the query says that this one reads the right side for them (`GLOBAL JOIN`). */
	isGlobal = false;
	/** The right side is read again for each chunk of the left one. */
	crossTable: Table | undefined;

	readonly algorithms: readonly JoinAlgorithm[];
	readonly useNulls: boolean;
	readonly limits: SizeLimits;
	readonly maxBlockSize: number;
	readonly unmatchedBlockSize: number;

	readonly #leftKeys: Expression[] = [];
	readonly #rightKeys: Expression[] = [];
	#leftTypes = new Map<string, DataType>();
	#rightTypes = new Map<string, DataType>();
	/** Name in the right table by name in the query. */
	readonly #originalNames = new Map<string, string>();
	readonly #renames = new Map<string, string>();
	readonly #rightAliases = new Map<string, string>();
	readonly #rightNamesByAlias = new Map<string, string>();

	constructor(settings: Settings) {
		this.algorithms = joinAlgorithms(settings);
		this.useNulls = settings.bool("join_use_nulls");
		this.maxBlockSize = settings.number("max_joined_block_size_rows");
		this.unmatchedBlockSize = settings.number("max_block_size");
		this.limits = {
			maxRows: settings.number("max_rows_in_join"),
			maxBytes: settings.number("max_bytes_in_join"),
			overflow: settings.string("join_overflow_mode") === "break" ? "break" : "throw",
		};
	}

	/** Forgets what an earlier analysis of the query has found. */
	reset(): void {
		this.clauses.length = 0;
		this.addedColumns.length = 0;
		this.#leftKeys.length = 0;
		this.#rightKeys.length = 0;
		this.#leftTypes.clear();
		this.#rightTypes.clear();
		this.#originalNames.clear();
		this.#renames.clear();
		this.joinedColumns = [];
	}

	resetKeys(): void {
		this.clauses.length = 0;
		this.#leftKeys.length = 0;
		this.#rightKeys.length = 0;
		this.#leftTypes.clear();
		this.#rightTypes.clear();
	}

	resetToCross(): void {
		this.resetKeys();
		this.kind = "cross";
	}

	isEnabled(algorithm: JoinAlgorithm): boolean {
		if (this.algorithms.includes("default") && (algorithm === "default" || algorithm === "hash" || algorithm === "direct")) return true;
		return this.algorithms.includes(algorithm);
	}

	get allowsParallelHash(): boolean {
		return (
			this.algorithms.includes("parallel_hash") &&
			this.rightTableName === "" &&
			(this.kind === "left" || this.kind === "inner") &&
			!this.isSpecial &&
			this.clauses.length === 1
		);
	}

	/** The right side is not read like any other table. */
	get isSpecial(): boolean {
		return !!(this.rightTableName || this.joinTable || this.keyValueTable || this.crossTable);
	}

	get isRange(): boolean {
		return this.range.type !== "none";
	}

	/** Cells of the right side can be missing, and are null then. */
	get rightBecomesNullable(): boolean {
		return this.useNulls && (this.kind === "left" || this.kind === "full");
	}

	get leftBecomesNullable(): boolean {
		return this.useNulls && (this.kind === "right" || this.kind === "full");
	}

	/** Takes the columns of the right table. Those that the left table has too get the prefix. */
	setJoinedColumns(columns: Iterable<NameAndType>, leftNames: ReadonlySet<string>, prefix: string): void {
		const seen = new Set<string>();
		for (const { name, type } of columns) {
			if (seen.has(name)) continue;
			seen.add(name);
			const unique = leftNames.has(name) ? prefix + name : name;
			this.joinedColumns.push({ name: unique, type });
			this.#originalNames.set(unique, name);
			if (unique !== name) this.#renames.set(name, unique);
		}
	}

	addClause(): void {
		this.clauses.push({ leftKeys: [], rightKeys: [] });
		if (this.joinTable && this.clauses.length > 1) throw new DbError("NOT_IMPLEMENTED", "StorageJoin with ORs is not supported");
	}

	#addKey(leftName: string, rightName: string, left: Expression, right: Expression): void {
		const clause = this.clauses.at(-1)!;
		clause.leftKeys.push(leftName);
		clause.rightKeys.push(rightName);
		this.#leftKeys.push(left);
		this.#rightKeys.push(right);
	}

	addUsingKey(key: Expression): void {
		this.#addKey(columnName(key), this.renamed(aliasOrColumnName(key)), key, key);
	}

	addOnKeys(left: Expression, right: Expression): void {
		const name = columnName(right);
		const alias = aliasOrColumnName(right);
		this.#addKey(columnName(left), alias, left, right);
		this.#rightAliases.set(name, alias);
		this.#rightNamesByAlias.set(alias, name);
	}

	/** Adds a condition on one side only to the current clause. */
	addCondition(condition: Expression, isLeft: boolean): void {
		const clause = this.clauses.at(-1)!;
		const side = isLeft ? "leftCondition" : "rightCondition";
		const current = clause[side];
		if (!current) clause[side] = condition;
		else if (current.kind === "function" && current.name === "and") {
			(current as FunctionCall).args.push(condition);
		} else clause[side] = { kind: "function", name: "and", args: [current, condition] };
	}

	/** Name in the query of a column of the right table. */
	renamed(name: string): string {
		return this.#renames.get(name) ?? name;
	}

	renamedOrAlias(name: string): string {
		const renamed = this.renamed(name);
		return this.#rightAliases.get(renamed) ?? renamed;
	}

	originalName(name: string): string {
		return this.#originalNames.get(name) ?? name;
	}

	nameOfAlias(alias: string): string {
		return this.#rightNamesByAlias.get(alias) ?? alias;
	}

	/** Expressions to be computed on the left side before the join. */
	get leftExpressions(): Expression[] {
		return [...this.#leftKeys, ...this.clauses.flatMap(({ leftCondition }) => leftCondition ?? [])];
	}

	get rightExpressions(): Expression[] {
		return [...(this.on ? this.#rightKeys : []), ...this.clauses.flatMap(({ rightCondition }) => rightCondition ?? [])];
	}

	/** How many times a column of the right table is a key of `ON`. */
	countInKeys(name: string): number {
		if (this.using) return 0;
		return this.clauses.reduce((count, { rightKeys }) => count + rightKeys.filter((key) => key === name).length, 0);
	}

	#pairs(): (readonly [left: string, right: string])[] {
		return this.clauses.flatMap(({ leftKeys, rightKeys }) => leftKeys.map((left, i) => [left, rightKeys[i]!] as const));
	}

	/** Keys of the right side that the query asks for. */
	requiredRightKeys(): Set<string> {
		const added = new Set(this.addedColumns.map(({ name }) => name));
		return new Set(this.#pairs().flatMap(([, right]) => (added.has(this.renamed(right)) ? right : [])));
	}

	/** Columns to read from the right side, as name there and name in the query. `computed` are those that {@link rightExpressions} give. */
	requiredColumns(computed: ReadonlySet<string>, neededForThem: Iterable<string>): [name: string, alias: string][] {
		const required = new Set(neededForThem);
		const wanted = [...this.#pairs().map(([, right]) => right), ...this.addedColumns.map(({ name }) => name)];
		// One column is needed at least to know the number of rows.
		if (wanted.length === 0 && this.joinedColumns.length > 0) wanted.push(this.joinedColumns[0]!.name);
		for (const name of wanted) if (!computed.has(name)) required.add(name);
		return Array.from(required, (name) => [this.originalName(name), name]);
	}

	/** The columns that the join adds, with the types that they have in the result. */
	addedWithTypes(): NameAndType[] {
		return this.addedColumns.map(({ name, type }) => {
			const wanted = (this.using ? this.#rightTypes.get(name) : undefined) ?? type;
			return { name, type: this.rightBecomesNullable ? makeNullableSafe(wanted) : wanted };
		});
	}

	/**
	 * Columns of the left side with the types that they have after the join, and then those that the join adds. What is constant on
	 * the left stays so, even if rows of the right side alone have the default value there.
	 */
	resultColumns(left: Header, correctNullability: boolean): NameAndType[] {
		if (this.using) this.#findCommonTypes(left, this.joinedColumns);
		const columns = left.map((column): NameAndType => {
			const wanted = (this.using ? this.#leftTypes.get(column.name) : undefined) ?? column.type;
			const type = correctNullability && this.leftBecomesNullable ? makeNullableSafe(wanted) : wanted;
			return type === column.type ? column : { name: column.name, type };
		});
		return [...columns, ...this.addedWithTypes()];
	}

	#findCommonTypes(left: Header, right: Header): void {
		if (this.#leftTypes.size > 0 || this.#rightTypes.size > 0) return;
		if (this.strictness === "asof" && this.clauses.length !== 1)
			throw new DbError("NOT_IMPLEMENTED", "ASOF join over multiple keys is not supported");
		const leftTypes = new Map(left.map(({ name, type }) => [name, type]));
		const rightTypes = new Map(right.map(({ name, type }) => [this.renamed(name), type]));
		const strict = this.isEnabled("full_sorting_merge");
		for (const [leftName, rightName] of this.#pairs()) {
			const leftType = leftTypes.get(leftName);
			const rightType = rightTypes.get(rightName);
			if (!leftType || !rightType) {
				this.#leftTypes.clear();
				this.#rightTypes.clear();
				return;
			}
			if (strict ? leftType.equals(rightType) : sameUpToNullable(leftType, rightType)) continue;
			let common: DataType;
			try {
				common = getLeastSupertype([leftType, rightType]);
			} catch (error) {
				throw new DbError(
					"TYPE_MISMATCH",
					`Can't infer common type for joined columns: ${leftName}: ${leftType.name} at left, ${rightName}: ${rightType.name} at right. ${toDbError(error).message}`,
				);
			}
			if (this.isSpecial && !common.equals(rightType)) {
				throw new DbError("TYPE_MISMATCH", `Can't change type for right table: ${rightName}: ${rightType.name} -> ${common.name}.`);
			}
			this.#leftTypes.set(leftName, common);
			this.#rightTypes.set(rightName, common);
		}
	}

	/** What has to be done with the columns of both sides so that the keys have the same type, and so that columns are nullable. */
	convertingActions(left: Header, right: Header, context: FunctionContext): { left?: ActionsDag; right?: ActionsDag } {
		this.#findCommonTypes(left, right);
		const leftNames = new Map<string, string>();
		const rightNames = new Map<string, string>();
		const leftActions = this.#convert(left, this.#leftTypes, leftNames, this.leftBecomesNullable, context);
		const rightActions = this.#convert(right, this.#rightTypes, rightNames, this.rightBecomesNullable, context);
		for (const clause of this.clauses) {
			clause.leftKeys = clause.leftKeys.map((name) => leftNames.get(name) ?? name);
			clause.rightKeys = clause.rightKeys.map((name) => rightNames.get(name) ?? name);
		}
		return { ...(leftActions && { left: leftActions }), ...(rightActions && { right: rightActions }) };
	}

	/** With `ON`, converted keys become new columns; their names go to `renames`. With `USING` they take the place of the old ones. */
	#convert(
		source: Header,
		typeOf: ReadonlyMap<string, DataType>,
		renames: Map<string, string>,
		addNull: boolean,
		context: FunctionContext,
	): ActionsDag | undefined {
		const change = (columns: Header, target: Header, casted?: Map<string, string>): ActionsDag =>
			ActionsDag.converting(context, columns, target, "name", castFunction(), types.string, { ignoreConstants: true, casted });
		const changed = source.map((column) => {
			// The keys of both sides count as changed, also where one of them has the common type already.
			const type = typeOf.get(column.name);
			return type ? { name: column.name, type } : column;
		});
		const converting = changed.some((column, i) => column !== source[i])
			? change(source, changed, this.using ? undefined : renames)
			: undefined;
		if (!addNull) return converting;
		const columns: Header = converting?.outputs ?? source;
		const onlyKeys = new Set(renames.values());
		const nullable = columns.map((column) =>
			onlyKeys.has(column.name) ? column : { name: column.name, type: makeNullableSafe(column.type) },
		);
		if (columns.every(({ name }) => onlyKeys.has(name))) return converting;
		const addingNull = change(columns, nullable);
		return converting ? ActionsDag.merge(converting, addingNull) : addingNull;
	}

	/**
	 * What the join has to do. To be called after {@link convertingActions}. `right` is what the right side gives. With `ownKeys` the
	 * result has all columns of the right side; otherwise keys, which are equal, are taken from the left side.
	 */
	describe(right: Header, ownKeys = false): JoinDescription {
		const rightTypes = new Map(right.map(({ name, type }) => [name, type]));
		const required = this.requiredRightKeys();
		const fromLeft = new Map<string, string>();
		const fromRight = new Map<string, string>();
		for (const [left, key] of this.#pairs()) {
			if (!required.has(key)) fromRight.set(left, key);
			else if (!fromLeft.has(key)) fromLeft.set(key, left);
		}
		const clauses = this.clauses.map(
			({ leftKeys, rightKeys, leftCondition, rightCondition }): JoinClause => ({
				leftKeys,
				rightKeys,
				leftCondition: leftCondition && columnName(leftCondition),
				rightCondition: rightCondition && columnName(rightCondition),
			}),
		);
		const isCross = this.kind === "cross" || this.kind === "comma";
		let added = right;
		if (ownKeys || clauses.length !== 1) fromLeft.clear();
		else {
			const { rightKeys } = clauses[0]!;
			added = right.filter(({ name }) => !rightKeys.includes(name));
			if (this.strictness === "asof" && this.asofInequality !== "range") {
				const key = rightKeys.at(-1)!;
				added = [...added, { name: key, type: rightTypes.get(key)! }];
				fromLeft.delete(key);
			}
		}
		return {
			kind: this.kind,
			strictness: this.asofInequality === "range" ? "range_asof" : this.strictness,
			clauses,
			asofInequality: this.asofInequality === "range" ? "greater_or_equals" : this.asofInequality,
			useNulls: this.useNulls,
			addedColumns: added.map(({ name, type, constant }) => ({ name, type, ...(constant && isCross && { constant }) })),
			rightKeysFromLeft: Array.from(fromLeft, ([name, leftName]) => ({ name, leftName, type: rightTypes.get(name)! })),
			...(this.using && { leftKeysFromRight: Array.from(fromRight, ([leftName, name]) => ({ leftName, name })) }),
			limits: this.limits,
			maxBlockSize: this.maxBlockSize,
			unmatchedBlockSize: this.unmatchedBlockSize,
		};
	}
}
