import { type Column, ColumnArray, ColumnFixedString, ColumnLowCardinality, ColumnNullable, ColumnString } from "../../../columns/index.ts";
import type { Block } from "../../../common/block.ts";
import { stringToBytes } from "../../../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { DbError } from "../../../common/errors.ts";
import type { ActionsDag } from "../../../interpreter/actions.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { type DataType, isArray, isStringOrFixedString } from "../../../types/index.ts";
import type { IndexDescription } from "../../table.ts";
import {
	buildCondition,
	CAN_BE_TRUE,
	constantOf,
	constantTruth,
	type FilterNode,
	filterNode,
	IndexSets,
	invert,
	isUseless,
	judge,
	outcome,
} from "../filter-tree.ts";
import { wholeNumber } from "../values.ts";
import { BloomFilter, type TextSeed, textSeed } from "./bloom-filter.ts";
import type { IndexAggregator, IndexCondition, SkipIndex } from "./index.ts";
import { Ngrams, type Tokenizer, Words } from "./tokens.ts";

/** One filter for each expression. */
export type TokenGranule = readonly BloomFilter[];

/** How texts become bits of a filter. */
class TokenFilters {
	readonly size: number;
	readonly #functions: number;
	readonly #seed: TextSeed;
	readonly #tokenizer: Tokenizer;

	constructor({ type, arguments: list }: IndexDescription) {
		const numbers = list.map((argument) => Number(wholeNumber(argument)));
		const [size, functions] = numbers.slice(-3) as [number, number];
		this.#tokenizer = type === "ngrambf_v1" ? new Ngrams(numbers[0]!) : new Words();
		this.size = size;
		this.#functions = functions;
		this.#seed = textSeed(wholeNumber(list.at(-1)));
	}

	make(): BloomFilter {
		return new BloomFilter(new Uint8Array(this.size));
	}

	add(filter: BloomFilter, bytes: Uint8Array, start: number, end: number): void {
		this.#tokenizer.split(bytes, start, end, (part, from, to) => filter.addText(part, from, to, this.#functions, this.#seed));
	}

	addRow(filter: BloomFilter, column: Column, row: number): void {
		if (column instanceof ColumnString) this.add(filter, column.chars, column.offsets[row]!, column.offsets[row + 1]!);
		else if (column instanceof ColumnFixedString) this.add(filter, column.chars, row * column.width, (row + 1) * column.width);
		else if (column instanceof ColumnLowCardinality) this.addRow(filter, column.dictionary, column.indexes[row]!);
		else if (column instanceof ColumnNullable && !column.isNullAt(row)) this.addRow(filter, column.nested, row);
	}

	ofText(text: string): BloomFilter {
		const filter = this.make();
		const bytes = stringToBytes(text);
		this.add(filter, bytes, 0, bytes.length);
		return filter;
	}

	ofPattern(pattern: string): BloomFilter {
		const filter = this.make();
		this.#tokenizer.splitPattern(pattern, (part, from, to) => filter.addText(part, from, to, this.#functions, this.#seed));
		return filter;
	}
}

class TokenAggregator implements IndexAggregator {
	readonly #names: readonly string[];
	readonly #filters: TokenFilters;
	readonly #granule: readonly BloomFilter[];
	empty = true;

	constructor(names: readonly string[], filters: TokenFilters) {
		this.#names = names;
		this.#filters = filters;
		this.#granule = names.map(() => filters.make());
	}

	update(block: Block, start: number, rows: number): void {
		this.#names.forEach((name, i) => {
			let column = block.find(name)!.column.full();
			let [from, to] = [start, start + rows];
			if (column instanceof ColumnArray) {
				from = column.offsets[from]!;
				to = column.offsets[to]!;
				column = column.data;
			}
			for (let row = from; row < to; row++) this.#filters.addRow(this.#granule[i]!, column, row);
		});
		if (rows > 0) this.empty = false;
	}

	write(output: ByteWriter): void {
		for (const filter of this.#granule) output.append(filter.bytes);
	}
}

/** The words of texts of which one must be in each of the columns. */
interface TokenAtom {
	readonly negated: boolean;
	/** For each alternative the filters of the columns. */
	readonly alternatives: readonly (readonly { readonly column: number; readonly filter: BloomFilter }[])[];
}

const comparisons = new Set([
	"equals",
	"not_equals",
	"has",
	"map_contains",
	"like",
	"not_like",
	"has_token",
	"starts_with",
	"ends_with",
	"multi_search_any",
]);

class TokenConditionBuilder {
	readonly #names: readonly string[];
	readonly #filters: TokenFilters;
	readonly #sets: IndexSets;

	constructor(names: readonly string[], filters: TokenFilters, sets: IndexSets) {
		this.#names = names;
		this.#filters = filters;
		this.#sets = sets;
	}

	atom(node: FilterNode): TokenAtom | boolean | undefined {
		const truth = constantTruth(node);
		if (truth !== undefined) return truth;
		if (node.kind !== "function" || node.args.length !== 2) return undefined;
		const name = node.function!;
		const [left, right] = node.args as [FilterNode, FilterNode];
		if (name === "in" || name === "not_in") return this.#in(name, left, right);
		if (!comparisons.has(name)) return undefined;
		const onRight = constantOf(right);
		if (onRight) return this.#compare(name, left, onRight.type, onRight.value);
		const onLeft = name === "equals" || name === "not_equals" ? constantOf(left) : undefined;
		return onLeft && this.#compare(name, right, onLeft.type, onLeft.value);
	}

	/** Finds the column of the index with the values of an expression, and the text that must be in it. */
	#column(key: FilterNode, type: DataType, text: unknown): { column: number; text: unknown } | undefined {
		if (key.function === "array_element") {
			// A key that a map does not have gives an empty text, so that says nothing.
			if (text === "" || (Array.isArray(text) && text.length === 0)) return undefined;
			const map = key.args[0]!.name;
			const keys = this.#names.indexOf(`map_keys(${map})`);
			if (keys < 0) {
				const values = this.#names.indexOf(`map_values(${map})`);
				return values < 0 ? undefined : { column: values, text };
			}
			const constant = constantOf(key.args[1]!);
			return constant && { column: keys, text: constant.value };
		}
		if (!isStringOrFixedString(type) && !isArray(type)) return undefined;
		const keys = this.#names.indexOf(`map_keys(${key.name})`);
		const column = keys >= 0 ? keys : this.#names.indexOf(key.name);
		return column < 0 ? undefined : { column, text };
	}

	#compare(name: string, key: FilterNode, type: DataType, value: unknown): TokenAtom | undefined {
		if (!isStringOrFixedString(type) && !isArray(type)) return undefined;
		const found = this.#column(key, type, value);
		if (!found) return undefined;
		const { column, text } = found;
		if (name === "map_contains" && !this.#names[column]!.startsWith("map_keys(")) return undefined;
		if (name === "multi_search_any") {
			if (!Array.isArray(text) || !text.every((item) => typeof item === "string")) return undefined;
			return { negated: false, alternatives: text.map((item) => [{ column, filter: this.#filters.ofText(item) }]) };
		}
		if (typeof text !== "string") return undefined;
		const filter = name.endsWith("like") ? this.#filters.ofPattern(text) : this.#filters.ofText(text);
		return { negated: name.startsWith("not_"), alternatives: [[{ column, filter }]] };
	}

	#in(name: string, left: FilterNode, right: FilterNode): TokenAtom | undefined {
		const parts = left.function === "tuple_cast" ? left.args : [left];
		const columns = parts.flatMap((part, element) => {
			const column = this.#names.indexOf(part.name);
			return column < 0 ? [] : [{ column, element }];
		});
		if (columns.length === 0 || !right.set) return undefined;
		const set = this.#sets.get(right.set);
		const elements = set?.elements;
		if (!set || !elements || !set.types.every(isStringOrFixedString)) return undefined;
		const alternatives = Array.from({ length: elements[0]!.size }, (_, row) =>
			columns.map(({ column, element }) => {
				const filter = this.#filters.make();
				this.#filters.addRow(filter, elements[element]!, row);
				return { column, filter };
			}),
		);
		return { negated: name === "not_in", alternatives };
	}
}

class TokenIndex implements SkipIndex<TokenGranule> {
	readonly description: IndexDescription;
	readonly formats = [{ extension: ".idx", version: 1 }];
	readonly #filters: TokenFilters;

	constructor(description: IndexDescription) {
		this.description = description;
		this.#filters = new TokenFilters(description);
	}

	aggregator(): IndexAggregator {
		return new TokenAggregator(this.description.names, this.#filters);
	}

	read(input: ByteReader): TokenGranule {
		return this.description.names.map(() => new BloomFilter(input.take(this.#filters.size).slice()));
	}

	async condition(filter: ActionsDag, context: QueryContext): Promise<IndexCondition<TokenGranule>> {
		const sets = new IndexSets(context);
		const condition = await sets.build(() => {
			const builder = new TokenConditionBuilder(this.description.names, this.#filters, sets);
			return buildCondition(filterNode(filter.outputs[0]!), (node) => builder.atom(node));
		});
		const check = (granule: TokenGranule, { alternatives, negated }: TokenAtom): number => {
			const found = alternatives.some((columns) => columns.every(({ column, filter }) => granule[column]!.contains(filter)));
			return negated ? invert(outcome(found, true)) : outcome(found, true);
		};
		return {
			useless: isUseless(condition),
			check: (granules) => granules.map((granule) => (judge(condition, (atom) => check(granule, atom)) & CAN_BE_TRUE) !== 0),
		};
	}
}

export const makeTokenIndex = (description: IndexDescription): SkipIndex<TokenGranule> => new TokenIndex(description);

/** The most bytes that one filter may have. */
const MOST_BYTES = 2 ** 30;

export function validateTokenIndex({ type, types, arguments: list }: IndexDescription): void {
	for (const columnType of types) {
		if (isStringOrFixedString(isArray(columnType) ? columnType.nested : columnType)) continue;
		throw new DbError(
			"INCORRECT_QUERY",
			"Bloom filter index can be used only with `string`, `fixed_string`, `low_cardinality(string)`, " +
				"`low_cardinality(fixed_string)` column or array with `string` or `fixed_string` values column.",
		);
	}
	const [kind, count] = type === "ngrambf_v1" ? ["ngrambf", 4] : ["tokenbf", 3];
	if (list.length !== count) throw new DbError("INCORRECT_QUERY", `\`${kind}\` index must have exactly ${count} arguments.`);
	if (list.some((argument) => argument.type !== "uint64")) {
		throw new DbError("BAD_ARGUMENTS", "All parameters to *bf_v1 index must be unsigned integers");
	}
	// The first two are looked at for both kinds, although one kind has the length of its pieces in front.
	const [size, functions] = list.map((argument) => Number(wholeNumber(argument)));
	if (size === 0) throw new DbError("BAD_ARGUMENTS", "The size of bloom filter cannot be zero");
	if (functions === 0) throw new DbError("BAD_ARGUMENTS", "The number of hash functions for bloom filter cannot be zero");
	if (size! > MOST_BYTES) throw new DbError("BAD_ARGUMENTS", `The size of bloom filter cannot be more than ${MOST_BYTES}`);
}
