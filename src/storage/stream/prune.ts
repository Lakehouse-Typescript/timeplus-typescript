import type { Column } from "../../columns/index.ts";
import { Block, type NamedColumn } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { evaluateSync } from "../../interpreter/constant.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { convertValue } from "../../interpreter/convert-value.ts";
import { setKey } from "../../interpreter/expression.ts";
import { literalToValue, literalType, valueToLiteral } from "../../interpreter/literal.ts";
import { inFunctions, type PreparedSet, type PreparedSets } from "../../interpreter/set.ts";
import { cloneNode, type Expression, formatNode, type LiteralValue } from "../../parser/index.ts";
import { fillSet } from "../mergetree/filter-tree.ts";
import type { ReadRequest } from "../table.ts";
import type { Sharding } from "./sharding.ts";

/** Which shards of a stream a query has to read. */

/** A value that a column must have. */
interface Equality {
	readonly name: string;
	/** Has one row. */
	readonly value: Column;
}

/** What a row must have to meet a condition. */
type Conjunction = readonly Equality[];

/** Reads the setting `shards`, such as `0,2`. */
export function parseShards(setting: string, count = Number.POSITIVE_INFINITY): number[] {
	const invalid = (message: string): DbError => new DbError("INVALID_SHARD_ID", message);
	const shards = setting.split(",").map((text) => {
		const [, sign, digits] = /^\s*([+-]?)(\d+)/.exec(text) ?? [];
		if (digits === undefined) throw invalid(`Invalid shard : ${text}`);
		if (BigInt(digits) >= 2n ** 64n) throw invalid(`Shard ${text} is too big`);
		if (Number(digits) > 1000 || (sign === "-" && Number(digits) > 0)) throw invalid(`Invalid shard: ${text}, too big shard ID`);
		return Number(digits);
	});
	for (const shard of shards) {
		if (shard < count) continue;
		throw invalid(`Invalid shard_id=${shard}. The stream has only ${count} shards and the max shard id is ${count - 1}`);
	}
	return shards;
}

const isLiteral = (node: Expression): boolean => node.kind === "literal";

/** Puts values in the place of parts that do not depend on any row. */
function foldConstants(node: Expression, context: QueryContext): Expression {
	if (node.kind !== "function") return node;
	node.args = node.args.map((argument, i) => (i === 1 && inFunctions.has(node.name) ? argument : foldConstants(argument, context)));
	if (!node.args.every(isLiteral) || node.args.length === 0) return node;
	try {
		const { value, type } = evaluateSync(cloneNode(node), context);
		const literal = valueToLiteral(value, type);
		return literal ? { kind: "literal", value: literal } : node;
	} catch {
		return node;
	}
}

/** The value of a literal, also if it is cast to a type and `casts` allows that. */
function literalOf(node: Expression, casts: boolean): LiteralValue | undefined {
	if (node.kind === "literal") return node.value;
	const isCast = casts && node.kind === "function" && (node.name === "cast" || node.name === "_cast");
	return isCast && node.args[0]?.kind === "literal" ? node.args[0].value : undefined;
}

function literalsOf(nodes: readonly Expression[], casts: boolean): LiteralValue[] | undefined {
	const values = nodes.map((node) => literalOf(node, casts));
	return values.every((value) => value !== undefined) ? (values as LiteralValue[]) : undefined;
}

/** Elements of the right side of `IN`, or nothing if they are not all plain values. */
function elementsOf(node: Expression): readonly LiteralValue[] | undefined {
	if (node.kind === "literal") return node.value.type === "tuple" ? node.value.value : [node.value];
	return node.kind === "function" && node.name === "tuple_cast" ? literalsOf(node.args, false) : undefined;
}

/** The same for rows with several values. */
function rowsOf(node: Expression, size: number): (readonly LiteralValue[])[] | undefined {
	let rows: (readonly LiteralValue[] | undefined)[] = [];
	if (node.kind === "literal" && node.value.type === "tuple") {
		rows = node.value.value.map((row) => (row.type === "tuple" ? row.value : undefined));
	} else if (node.kind === "function" && node.name === "tuple_cast") {
		rows = node.args.map((row) => (row.kind === "function" && row.name === "tuple_cast" ? literalsOf(row.args, true) : undefined));
	}
	return rows.every((row) => row?.length === size) ? (rows as LiteralValue[][]) : undefined;
}

class ConditionReader {
	readonly #sharding: Sharding;
	/** How many more conjunctions there may be. */
	left: number;

	constructor(sharding: Sharding, most: number) {
		this.#sharding = sharding;
		this.left = most;
	}

	/** `name = value`, if the expression of the shards needs the column. */
	#equals(name: Expression | undefined, literal: LiteralValue | undefined): Conjunction[] {
		if (name?.kind !== "identifier" || !literal || literal.type === "null") return [];
		const column = this.#sharding.required.find((one) => one.name === name.parts.join("."));
		if (!column) return [];
		const from = literalType(literal);
		const value = convertValue(literalToValue(literal, from), from, column.type);
		return value === null ? [] : [[{ name: column.name, value: column.type.columnOf([value]) }]];
	}

	#in(left: Expression, right: Expression): Conjunction[] {
		const names = left.kind === "function" && left.name === "tuple_cast" ? left.args : undefined;
		const elements = names ? rowsOf(right, names.length) : elementsOf(right)?.map((element) => [element]);
		if (!elements) return [];
		const found: Conjunction[] = [];
		const seen = new Set<string>();
		for (const values of elements) {
			let row: Conjunction[];
			if (names) {
				const texts = values.map((value) => (value.type === "null" ? undefined : formatNode({ kind: "literal", value })));
				// A null is like any other value here.
				const isKnown = texts.includes(undefined)
					? [...seen].some((known) => (JSON.parse(known) as string[]).every((text, i) => text === (texts[i] ?? text)))
					: seen.has(JSON.stringify(texts));
				if (isKnown) continue;
				seen.add(JSON.stringify(texts));
				const parts = names.map((name, i) => this.#equals(name, values[i]));
				if (parts.some((part) => part.length === 0)) return [];
				row = [parts.flatMap(([part]) => part!)];
			} else row = this.#equals(left, values[0]);
			if (row.length === 0 || this.left < 1) return [];
			this.left--;
			found.push(...row);
		}
		return found;
	}

	/** What rows must have to meet the condition; empty if that cannot be told. */
	read(node: Expression): Conjunction[] {
		if (node.kind !== "function" || this.left < 1) return [];
		const [left, right] = node.args;
		switch (node.name) {
			case "equals": {
				this.left--;
				const literal = [left!, right!].find((side) => side.kind === "literal");
				return this.#equals(left!.kind === "identifier" ? left : right, literal?.kind === "literal" ? literal.value : undefined);
			}
			case "in":
				return this.#in(left!, right!);
			case "or": {
				const parts = node.args.map((argument) => this.read(argument));
				return parts.some((part) => part.length === 0) ? [] : parts.flat();
			}
			case "and": {
				let result: Conjunction[] = [];
				for (const argument of node.args) {
					const part = this.read(argument);
					if (part.length === 0) continue;
					result = result.length === 0 ? part : result.flatMap((one) => part.map((other) => [...one, ...other]));
				}
				return result;
			}
			default:
				return [];
		}
	}
}

/** The values of a set as they would be written in brackets. Undefined if there are too many of them or any is null. */
async function listOf(set: PreparedSet, most: number, context: QueryContext): Promise<LiteralValue[] | undefined> {
	let filled: PreparedSet | undefined;
	try {
		filled = await set.forIndex(context.settings, (step, target) => fillSet(step, target, context));
	} catch (error) {
		if (error instanceof DbError && error.codeName === "NOT_IMPLEMENTED") return undefined;
		throw error;
	}
	const elements = filled?.elements;
	if (!filled || !elements || filled.size > most) return undefined;
	if (filled.size === 0) return [];
	const [column] = elements;
	if (elements.length !== 1) return undefined;
	const values = Array.from({ length: column!.size }, (_, row) => valueToLiteral(column!.get(row), filled.types[0]!));
	return values.every((value) => value && value.type !== "null") ? (values as LiteralValue[]) : undefined;
}

/**
 * Puts lists of values in the place of subqueries on the right of `IN`. Returns true if one of them is empty, so that no row can meet
 * the condition; `decides` says that the condition is false whenever this part of it is.
 */
async function readSubqueries(node: Expression, sets: PreparedSets, most: number, context: QueryContext, decides = true): Promise<boolean> {
	if (node.kind !== "function") return false;
	let isEmpty = false;
	for (const argument of node.args) {
		if (await readSubqueries(argument, sets, most, context, decides && node.name === "and")) isEmpty = true;
	}
	const [, right] = node.args;
	if (node.name !== "in" || right?.kind !== "subquery") return isEmpty;
	const set = sets.find(setKey(right));
	const values = set && (await listOf(set, most, context));
	if (values?.length === 0) return isEmpty || decides;
	if (values) node.args[1] = { kind: "literal", value: { type: "tuple", value: values } };
	return isEmpty;
}

/** The shards that can have rows for a query, if its conditions tell. */
async function usedShards(sharding: Sharding, request: ReadRequest): Promise<readonly number[] | undefined> {
	const { query, sets, streaming, context } = request;
	if (!query) return undefined;
	// Conditions may be about the other side of a join.
	if (query.from?.some((element) => element.kind === "table" && element.join)) return undefined;
	const conditions = [query.prewhere, query.where].filter((condition) => condition !== undefined);
	if (conditions.length === 0) return undefined;
	const most = context.settings.number("optimize_skip_unused_shards_limit");
	if (most <= 0 || most >= 2 ** 63) {
		throw new DbError("ARGUMENT_OUT_OF_BOUND", "optimize_skip_unused_shards_limit out of range (0, 9223372036854775807]");
	}
	const condition: Expression = conditions.length === 1 ? conditions[0]! : { kind: "function", name: "and", args: conditions };
	const own = cloneNode(condition);
	if (sets && context.settings.bool("optimize_skip_unused_shards_with_subqueries")) {
		if ((await readSubqueries(own, sets, most, context)) && !streaming) return [];
	}
	const folded = foldConstants(own, context);
	if (folded.kind === "literal") return folded.value.type === "uint64" && folded.value.value === 0n ? [] : undefined;
	const reader = new ConditionReader(sharding, most + 1);
	const found = reader.read(folded);
	if (found.length === 0 || reader.left < 1) return undefined;
	const { required } = sharding;
	const shards = new Set<number>();
	for (const one of found) {
		const values = new Map<string, Column>();
		const canBeTrue = one.every(({ name, value }) => {
			const known = values.get(name);
			values.set(name, known ?? value);
			return !known || known.compare(0, value, 0, 1) === 0;
		});
		if (!canBeTrue) continue;
		if (required.some(({ name }) => !values.has(name))) return undefined;
		const columns = required.map(({ name, type }): NamedColumn => ({ name, type, column: values.get(name)! }));
		shards.add(sharding.shardsOf(sharding.evaluate(new Block(columns, 1)))[0]!);
	}
	return [...shards].sort((a, b) => a - b);
}

/** Numbers of the shards that a query reads. None at all if there cannot be a row, which only happens if the query ends. */
export async function shardsToRead(sharding: Sharding, request: ReadRequest): Promise<readonly number[]> {
	const { settings, origin } = request.context;
	// Another server that spreads a query over the shards of this stream asks for them one by one.
	if (origin?.shardNumber && origin.shardCount === sharding.count) return [origin.shardNumber - 1];
	const setting = settings.string("shards");
	if (setting) return parseShards(setting, sharding.count);
	const all = Array.from({ length: sharding.count }, (_, shard) => shard);
	if (sharding.count === 1 || !settings.bool("optimize_skip_unused_shards")) return all;
	if (!sharding.isDeterministic && !settings.bool("allow_nondeterministic_optimize_skip_unused_shards")) return all;
	const shards = await usedShards(sharding, request);
	return !shards || (shards.length === 0 && request.streaming) ? all : shards;
}

/** The same for shards that are other servers. The settings can ask for an error if no server can be left out. */
export async function serversToRead(sharding: Sharding | undefined, count: number, request: ReadRequest): Promise<readonly number[]> {
	const { settings } = request.context;
	const all = Array.from({ length: count }, (_, shard) => shard);
	if (count === 1 || !settings.bool("optimize_skip_unused_shards")) return all;
	const isUsable = sharding && (sharding.isDeterministic || settings.bool("allow_nondeterministic_optimize_skip_unused_shards"));
	const shards = isUsable ? await usedShards(sharding, { ...request, sets: undefined }) : undefined;
	if (shards) return shards.length === 0 && request.streaming ? all : shards;
	const force = settings.number("force_optimize_skip_unused_shards");
	if (force !== 2 && !(force === 1 && sharding)) return all;
	const reason = !sharding ? "No sharding key" : `Sharding key ${isUsable ? `${sharding.column} is not used` : "is not deterministic"}`;
	throw new DbError("UNABLE_TO_SKIP_UNUSED_SHARDS", reason);
}
