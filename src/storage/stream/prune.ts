import type { Column } from "../../columns/index.ts";
import { Block, type NamedColumn } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { castColumn } from "../../interpreter/cast.ts";
import { evaluateSync } from "../../interpreter/constant.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { literalToValue, literalType, valueToLiteral } from "../../interpreter/literal.ts";
import { cloneNode, type Expression, type LiteralValue, type SelectQuery } from "../../parser/index.ts";
import type { Sharding } from "./sharding.ts";

/** Which shards of a stream a query has to read. */

/** Values of columns that a row must have to meet a condition. */
type Conjunction = ReadonlyMap<string, Column>;

/** Reads the setting `shards`, such as `0,2`. */
export function parseShards(setting: string, count: number): number[] {
	const invalid = (message: string): DbError => new DbError("INVALID_SHARD_ID", message);
	const shards = setting.split(",").map((text) => {
		const digits = /^\s*\+?(\d+)/.exec(text)?.[1];
		if (digits === undefined) throw invalid(`Invalid shard : ${text}`);
		if (BigInt(digits) >= 2n ** 64n) throw invalid(`Shard ${text} is too big`);
		if (Number(digits) > 1000) throw invalid(`Invalid shard: ${text}, too big shard ID`);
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
	node.args = node.args.map((argument) => foldConstants(argument, context));
	if (!node.args.every(isLiteral) || node.args.length === 0) return node;
	try {
		const { value, type } = evaluateSync(cloneNode(node), context);
		const literal = valueToLiteral(value, type);
		return literal ? { kind: "literal", value: literal } : node;
	} catch {
		return node;
	}
}

class ConditionReader {
	readonly #sharding: Sharding;
	readonly #context: QueryContext;
	/** How many more conjunctions there may be. */
	left: number;

	constructor(sharding: Sharding, context: QueryContext, most: number) {
		this.#sharding = sharding;
		this.#context = context;
		this.left = most;
	}

	/** `name = value`, if the expression of the shards needs the column. */
	#equals(name: Expression | undefined, literal: LiteralValue | undefined): Conjunction[] {
		if (name?.kind !== "identifier" || !literal || literal.type === "null") return [];
		const column = this.#sharding.required.find((one) => one.name === name.parts.join("."));
		if (!column) return [];
		const from = literalType(literal);
		const value = from.columnOf([literalToValue(literal, from)]);
		try {
			const cast = castColumn(value, from, column.type, this.#context, "accurate_or_null").full();
			const plain = cast.get(0);
			return plain === null ? [] : [new Map([[column.name, column.type.columnOf([plain])]])];
		} catch {
			return [];
		}
	}

	/** Elements of the right side of `IN`, or nothing if they are not all plain values. */
	#elements(node: Expression): LiteralValue[] | undefined {
		if (node.kind === "literal") return node.value.type === "tuple" ? [...node.value.value] : [node.value];
		if (node.kind !== "function" || node.name !== "tuple_cast") return undefined;
		const values = node.args.map((argument) => (argument.kind === "literal" ? argument.value : undefined));
		return values.every((value) => value !== undefined) ? (values as LiteralValue[]) : undefined;
	}

	#in(left: Expression, right: Expression): Conjunction[] {
		const elements = this.#elements(right);
		if (!elements) return [];
		const names = left.kind === "function" && left.name === "tuple_cast" ? left.args : undefined;
		const found: Conjunction[] = [];
		for (const element of elements) {
			let row: Conjunction[];
			if (names) {
				const values = element.type === "tuple" ? element.value : [];
				if (values.length !== names.length) return [];
				const parts = names.map((name, i) => this.#equals(name, values[i]));
				if (parts.some((part) => part.length === 0)) return [];
				row = [new Map(parts.flatMap(([part]) => [...part!]))];
			} else row = this.#equals(left, element);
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
					// The first condition on a column counts. The query checks the others.
					result = result.length === 0 ? part : result.flatMap((one) => part.map((other) => new Map([...other, ...one])));
				}
				return result;
			}
			default:
				return [];
		}
	}
}

/** Leaves out shards that cannot have rows for a query. */
function skipUnused(sharding: Sharding, all: readonly number[], query: SelectQuery, context: QueryContext): readonly number[] {
	// Conditions may be about the other side of a join.
	if (query.from?.some((element) => element.kind === "table" && element.join)) return all;
	const conditions = [query.prewhere, query.where].filter((condition) => condition !== undefined);
	if (conditions.length === 0) return all;
	const most = context.settings.number("optimize_skip_unused_shards_limit");
	if (most <= 0 || most >= 2 ** 63) {
		throw new DbError("ARGUMENT_OUT_OF_BOUND", "optimize_skip_unused_shards_limit out of range (0, 9223372036854775807]");
	}
	const condition: Expression = conditions.length === 1 ? conditions[0]! : { kind: "function", name: "and", args: conditions };
	const folded = foldConstants(cloneNode(condition), context);
	if (folded.kind === "literal") return folded.value.type === "uint64" && folded.value.value === 0n ? [] : all;
	const reader = new ConditionReader(sharding, context, most + 1);
	const found = reader.read(folded);
	if (found.length === 0 || reader.left < 1) return all;
	const { required } = sharding;
	if (found.some((one) => required.some(({ name }) => !one.has(name)))) return all;
	const shards = new Set<number>();
	for (const one of found) {
		const columns = required.map(({ name, type }): NamedColumn => ({ name, type, column: one.get(name)! }));
		shards.add(sharding.shardsOf(sharding.evaluate(new Block(columns, 1)))[0]!);
	}
	return [...shards].sort((a, b) => a - b);
}

/** Numbers of the shards that a query reads. None at all if there cannot be a row, which only happens if the query ends. */
export function shardsToRead(
	sharding: Sharding,
	query: SelectQuery | undefined,
	isStreaming: boolean,
	context: QueryContext,
): readonly number[] {
	const { settings } = context;
	const setting = settings.string("shards");
	if (setting) return parseShards(setting, sharding.count);
	const all = Array.from({ length: sharding.count }, (_, shard) => shard);
	if (sharding.count === 1 || !query || !settings.bool("optimize_skip_unused_shards")) return all;
	if (!sharding.isDeterministic && !settings.bool("allow_nondeterministic_optimize_skip_unused_shards")) return all;
	const shards = skipUnused(sharding, all, query, context);
	return shards.length === 0 && isStreaming ? all : shards;
}
