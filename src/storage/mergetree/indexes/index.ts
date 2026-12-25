import type { Block } from "../../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { DbError } from "../../../common/errors.ts";
import type { ActionsDag } from "../../../interpreter/actions.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { IndexDescription } from "../../table.ts";
import { type BloomGranule, makeBloomIndex, validateBloomIndex } from "./bloom.ts";
import { type HypothesisGranule, makeHypothesisIndex, validateHypothesisIndex } from "./hypothesis.ts";
import { type MinMaxGranule, makeMinMaxIndex } from "./min-max.ts";
import { makeSetIndex, type SetGranule, validateSetIndex } from "./set.ts";
import { makeTokenIndex, type TokenGranule, validateTokenIndex } from "./token-bloom.ts";

/** Collects what one granule of an index says about its rows. */
export interface IndexAggregator {
	/** No rows came yet. */
	readonly empty: boolean;
	update(block: Block, start: number, rows: number): void;
	write(output: ByteWriter): void;
}

/** A condition of a query as one index sees it. */
export interface IndexCondition<Granule> {
	/** The index cannot say that any granule is not needed. */
	readonly useless: boolean;
	/** For each granule whether it may have rows that meet the condition. */
	check(granules: readonly Granule[]): boolean[];
}

/** An index over some granules of a part at a time. Its values are in files next to those of the columns. */
export interface SkipIndex<Granule = unknown> {
	readonly description: IndexDescription;
	/** Names of possible files, with the version of what is in them. The last one is written. */
	readonly formats: readonly { readonly extension: string; readonly version: number }[];
	aggregator(): IndexAggregator;
	read(input: ByteReader, version: number): Granule;
	/** Absent for indexes that can only be looked at together, as hypotheses. */
	condition?(filter: ActionsDag, context: QueryContext): Promise<IndexCondition<Granule>>;
}

export type IndexGranule = MinMaxGranule | SetGranule | BloomGranule | TokenGranule | HypothesisGranule;

interface IndexKind {
	make(description: IndexDescription): SkipIndex;
	validate?(description: IndexDescription, attach: boolean): void;
}

const kinds: Record<string, IndexKind> = {
	hypothesis: { make: makeHypothesisIndex, validate: validateHypothesisIndex },
	bloom_filter: { make: makeBloomIndex, validate: validateBloomIndex },
	tokenbf_v1: { make: makeTokenIndex, validate: validateTokenIndex },
	ngrambf_v1: { make: makeTokenIndex, validate: validateTokenIndex },
	set: { make: makeSetIndex, validate: validateSetIndex },
	minmax: { make: makeMinMaxIndex },
};

function kindOf(description: IndexDescription): IndexKind {
	const kind = Object.hasOwn(kinds, description.type) ? kinds[description.type] : undefined;
	if (kind) return kind;
	const available = Object.keys(kinds).join(", ");
	throw new DbError("INCORRECT_QUERY", `Unknown Index type '${description.type}'. Available index types: ${available}`);
}

export const makeSkipIndex = (description: IndexDescription): SkipIndex => kindOf(description).make(description);

/** Throws if an index cannot be made. Indexes of tables that are attached are looked at less closely. */
export function validateSkipIndex(description: IndexDescription, attach: boolean): void {
	kindOf(description).validate?.(description, attach);
}

/** Name of the files of an index without their extensions. */
export const indexFileName = (description: IndexDescription): string => `skp_idx_${description.name}`;
