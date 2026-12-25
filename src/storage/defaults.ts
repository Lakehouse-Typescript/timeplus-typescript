import { type Column, ColumnArray } from "../columns/index.ts";
import { Block, type Header, type NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { MissingValues } from "../formats/missing-values.ts";
import { describeColumn } from "../functions/core/structure.ts";
import { clockColumn } from "../functions/dates/now.ts";
import { type ActionsDag, CompiledActions } from "../interpreter/actions.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { buildExpressions } from "../interpreter/expression.ts";
import { valueToLiteral } from "../interpreter/literal.ts";
import { collectRequiredColumns, columnsFor, normalizeQuery } from "../interpreter/rewrite/index.ts";
import { QueryRewriteContext } from "../interpreter/rewrite-context.ts";
import { PreparedSets } from "../interpreter/set.ts";
import { call } from "../interpreter/tree.ts";
import { cloneNode, type Expression, type LiteralValue, type SelectQuery } from "../parser/index.ts";
import { type DataType, type DateTime64Type, isArray, isDateTime64, isLowCardinality, isNullable, isTuple } from "../types/index.ts";
import type { ColumnsDescription } from "./columns.ts";
import { nestedName } from "./mergetree/streams.ts";

export interface DefaultsOptions {
	/** Put the default in the place of nulls that a column cannot take, for `insert_null_as_default`. */
	readonly nullAsDefault?: boolean;
	/** Expressions such as `now()` have to be computed for each block. */
	readonly streaming?: boolean;
	/** For a step of a plan: {@link DefaultsFiller.actions} has to make all columns that are missing. */
	readonly asStep?: boolean;
	/** Columns without a default expression get what is there if nobody has given a value, see {@link DataType.fillers}. */
	readonly fillers?: boolean;
}

const takesNull = (type: DataType): boolean => isNullable(type) || (isLowCardinality(type) && isNullable(type.nested));
const column = (name: string): Expression => ({ kind: "identifier", parts: [name] });
const text = (value: string): Expression => ({ kind: "literal", value: { type: "string", value } });
const forStreams: Record<string, string> = { now: "__streaming_now", now64: "__streaming_now64" };

function useStreamingNow(node: Expression): Expression {
	if (node.kind !== "function") return node;
	return { ...node, name: forStreams[node.name] ?? node.name, args: node.args.map(useStreamingNow) };
}

/** Whether an expression is just `now64(3, 'UTC')` with the scale and time zone of the type, as the default of `_tp_time` is. */
function isClock(expression: Expression, type: DataType): boolean {
	if (!isDateTime64(type) || expression.kind !== "function" || expression.name !== "now64" || expression.args.length !== 2) return false;
	const [scale, zone] = expression.args.map((arg) => (arg.kind === "literal" && "value" in arg.value ? arg.value.value : undefined));
	return scale === BigInt(type.scale) && zone === type.timeZone;
}

/** The default of a type as a constant that stands in a query. */
function defaultLiteral(type: DataType): LiteralValue | undefined {
	if (isNullable(type)) return { type: "null" };
	if (isLowCardinality(type)) return defaultLiteral(type.nested);
	if (type.id === "bool") return { type: "uint64", value: 0n };
	if (type.id === "fixed_string") return { type: "string", value: "" };
	if (!isTuple(type)) return valueToLiteral(type.defaults(1).get(0), type);
	const value = type.elements.map(defaultLiteral);
	return value.includes(undefined) ? undefined : { type: "tuple", value: value as LiteralValue[] };
}

interface PlainColumn extends NameAndType {
	/** Another array of the same nested column. */
	readonly neighbor?: string | undefined;
	readonly isClock?: boolean;
}

/** Fills columns that are not there with the values of `DEFAULT` and `MATERIALIZED`, or with zeros, empty strings and so on. */
export class DefaultsFiller {
	/** Columns that a block has after {@link fill}. */
	readonly header: Header;
	readonly #available: Header;
	/** Columns that are made without expressions, which those of others may need. */
	readonly #plain: PlainColumn[] = [];
	readonly #actions: CompiledActions | undefined;
	readonly #fillers: boolean;
	/** What computes the columns; absent if there is nothing to compute. */
	readonly actions: ActionsDag | undefined;

	/** Makes `required` out of `available`. Columns of `available` keep their types. */
	constructor(available: Header, required: Header, columns: ColumnsDescription, context: QueryContext, options: DefaultsOptions = {}) {
		this.#available = available;
		this.#fillers = options.fillers ?? false;
		const has = new Map(available.map(({ name, type }) => [name, type]));
		const made = new Map<string, Expression>();
		// What the default of another column sees of one that nobody wants and that has no value: a plain constant, such as 0 for a date.
		const addConstant = (name: string): void => {
			const description = columns.get(name);
			if (!description || description.defaultKind || has.has(name) || required.some((one) => one.name === name)) return;
			const value = defaultLiteral(description.type);
			if (value) made.set(name, { kind: "literal", value, alias: name });
		};
		const add = (name: string, type: DataType, nullAsDefault: boolean): void => {
			const given = has.get(name);
			const fillsNulls = nullAsDefault && given !== undefined && takesNull(given) && !takesNull(type);
			if ((given && !fillsNulls) || made.has(name)) return;
			const description = columns.get(name);
			const expression = description?.defaultKind === "ephemeral" ? undefined : description?.defaultExpression;
			if (!expression) {
				if (!description && !required.some((one) => one.name === name)) return;
				const wanted = description?.type ?? type;
				const value = call("default_value_of_type_name", text(wanted.name));
				if (!given && options.asStep) made.set(name, { ...value, alias: name });
				else if (!given) {
					// All arrays of a nested column have the same sizes.
					const isInner = isArray(wanted) && nestedName(name) !== name;
					const neighbor = isInner ? available.find((one) => isArray(one.type) && nestedName(one.name) === nestedName(name)) : undefined;
					this.#plain.push({ name, type: wanted, neighbor: neighbor?.name });
					has.set(name, wanted);
				} else {
					made.set(name, { ...call("if_null", column(name), call("_cast", value, text(wanted.name))), alias: name });
				}
				return;
			}
			// Every INSERT into a stream comes here. Expressions would take longer than all the rest of a small one.
			if (options.streaming && !given && !options.asStep && isClock(expression, description!.type)) {
				this.#plain.push({ name, type: description!.type, isClock: true });
				has.set(name, description!.type);
				return;
			}
			const copy = options.streaming ? useStreamingNow(cloneNode(expression)) : cloneNode(expression);
			const needed = collectRequiredColumns(copy).names;
			const value = call("_cast", copy, text(description!.type.name));
			made.set(name, { ...(given ? call("if_null", column(name), value) : value), alias: name });
			// Nulls stay in columns that expressions look at, or `coalesce(a, 1)` would never see one.
			for (const other of needed) {
				addConstant(other);
				add(other, columns.get(other)?.type ?? type, false);
			}
		};
		for (const { name, type } of required) add(name, type, options.nullAsDefault ?? false);

		const input = [...available, ...this.#plain];
		if (made.size > 0) {
			this.actions = this.#build(made, input, context);
			this.#actions = new CompiledActions(this.actions, input);
			this.#actions.check(input);
		}
		const types = new Map((this.#actions?.header ?? input).map(({ name, type }) => [name, type]));
		this.header = required.map(({ name }) => {
			const type = types.get(name);
			if (!type) throw new DbError("LOGICAL_ERROR", `Cannot fill column ${name}`);
			return { name, type };
		});
	}

	#build(made: ReadonlyMap<string, Expression>, input: Header, context: QueryContext): ActionsDag {
		const others = input.filter(({ name }) => !made.has(name)).map(({ name }) => column(name));
		const select: SelectQuery = { kind: "select", select: [...others, ...made.values()] };
		const names = new Set(input.map(({ name }) => name));
		const { query } = normalizeQuery(select, names, new QueryRewriteContext(context));
		const expressions = query.select.slice(others.length);
		// Proton knows parts of columns, but has no way to compute with them here.
		const part = columnsFor(expressions, input).find(({ name }) => !names.has(name));
		if (part) {
			const message = `Not found column ${part.name}:  in block ${this.#available.map(describeColumn).join(", ")}`;
			throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", message);
		}
		return buildExpressions(query.select, input, context, { sets: new PreparedSets(), aliases: true, project: true });
	}

	fill(block: Block): Block {
		const { rows } = block;
		const plain = this.#plain.map(({ name, type, neighbor, isClock }) => {
			if (isClock) return { name, type, column: clockColumn(type as DateTime64Type, rows) };
			const sizes = neighbor === undefined ? undefined : (block.find(neighbor)!.column.full() as ColumnArray).offsets;
			const column =
				sizes && isArray(type)
					? new ColumnArray(sizes, type.nested.defaults(sizes[rows]!))
					: this.#fillers
						? type.fillers(rows)
						: type.defaults(rows);
			return { name, type, column };
		});
		const columns = [...this.#available.map(({ name }) => block.find(name)!), ...plain];
		if (!this.#actions) return pick(columns, this.header, rows);
		const result = this.#actions.run(
			columns.map((one) => one.column),
			rows,
		);
		const filled = this.#actions.header.map(({ name, type }, i) => ({ name, type, column: result.columns[i]!.full() }));
		return pick(filled, this.header, rows);
	}
}

function pick(columns: readonly (NameAndType & { column: Column })[], header: Header, rows: number): Block {
	const byName = new Map(columns.map((one) => [one.name, one]));
	return new Block(
		header.map(({ name }) => byName.get(name)!),
		rows,
	);
}

/** Puts values of `other` where `mask` is not 0. Rows behind the end of the mask stay. */
function mix(column: Column, other: Column, mask: Uint8Array): Column {
	const rows = column.size;
	const builder = column.builder(rows);
	const isOther = (row: number): boolean => row < mask.length && mask[row] !== 0;
	for (let start = 0; start < rows; ) {
		const fromOther = isOther(start);
		let end = start + 1;
		while (end < rows && isOther(end) === fromOther) end++;
		builder.appendRange(fromOther ? other : column, start, end);
		start = end;
	}
	return builder.finish();
}

/** Puts the values of `DEFAULT` into the cells that the input left out. */
export class CellDefaults {
	readonly #header: Header;
	readonly #columns: ColumnsDescription;
	readonly #context: QueryContext;
	/** One for each combination of columns with cells to fill. */
	readonly #fillers = new Map<string, DefaultsFiller>();

	constructor(header: Header, columns: ColumnsDescription, context: QueryContext) {
		this.#header = header;
		this.#columns = columns;
		this.#context = context;
	}

	fill(block: Block, missing: MissingValues): Block {
		if (missing.isEmpty) return block;
		const masks = this.#header.map(({ name }, i) => (this.#columns.get(name)?.defaultExpression ? missing.maskOf(i) : undefined));
		if (!masks.some((mask) => mask)) return block;
		const key = masks.map((mask) => (mask ? 1 : 0)).join("");
		let filler = this.#fillers.get(key);
		const isGiven = (_: unknown, i: number): boolean => !masks[i];
		if (!filler) {
			const given = this.#header.filter(isGiven).map(({ name, type }) => ({ name, type }));
			filler = new DefaultsFiller(given, this.#header, this.#columns, this.#context);
			this.#fillers.set(key, filler);
		}
		const defaults = filler.fill(new Block(block.columns.filter(isGiven), block.rows));
		return new Block(
			block.columns.map((one, i) => {
				const mask = masks[i];
				return mask ? { ...one, column: mix(one.column, defaults.columns[i]!.column, mask) } : one;
			}),
			block.rows,
		);
	}
}
