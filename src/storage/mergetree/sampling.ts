import { DbError } from "../../common/errors.ts";
import { findFunction } from "../../functions/function.ts";
import type { ActionNode, ActionsDag } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { type DataType, parseType } from "../../types/index.ts";
import { Range } from "./fields.ts";
import type { KeyCondition } from "./key-condition.ts";
import type { PartSchema } from "./schema.ts";

export interface Ratio {
	readonly numerator: bigint;
	readonly denominator: bigint;
}

/** `SAMPLE` and `OFFSET` as they were written: fractions, or numbers of rows if they are greater than 1. */
export interface SampleSize {
	readonly size: Ratio;
	readonly offset?: Ratio | undefined;
}

/** `SAMPLE` as a condition on the sampling key. */
export interface Sampling {
	/** Tells which rows of the granules belong to the sample. Absent if all do. */
	readonly filter?: { readonly actions: ActionsDag; readonly column: string } | undefined;
	/** The condition of the query together with that of the sample. */
	readonly key: KeyCondition;
	/** `_sample_factor` */
	readonly factor: number;
}

const all: Ratio = { numerator: 1n, denominator: 1n };
const none: Ratio = { numerator: 0n, denominator: 1n };

const isGreater = (a: Ratio, b: Ratio): boolean => a.numerator * b.denominator > b.numerator * a.denominator;
const isAll = ({ numerator, denominator }: Ratio): boolean => numerator === denominator;
const add = (a: Ratio, b: Ratio): Ratio => ({
	numerator: a.numerator * b.denominator + b.numerator * a.denominator,
	denominator: a.denominator * b.denominator,
});

/** A number of rows as a share of those that would be read without `SAMPLE`. */
function shareOf(wanted: Ratio, rows: number): Ratio {
	if (rows === 0) return all;
	const share = { numerator: wanted.numerator / wanted.denominator, denominator: BigInt(rows) };
	return isGreater(share, all) ? all : share;
}

/** How many values a sampling key can have. */
/** How many values a type has. A bool counts as the byte that it is. */
const universes: Partial<Record<DataType["id"], bigint>> = {
	bool: 1n << 8n,
	uint8: 1n << 8n,
	uint16: 1n << 16n,
	uint32: 1n << 32n,
	uint64: 1n << 64n,
};

/** Turns `SAMPLE` into a range of the sampling key. Undefined if no row can be in it. `estimate` gives the rows without it. */
export function sampleKey(
	key: KeyCondition,
	sample: SampleSize | undefined,
	{ metadata: { samplingKey } }: PartSchema,
	{ settings }: QueryContext,
	estimate: () => number,
): Sampling | undefined {
	const replicas = BigInt(settings.number("parallel_replicas_count"));
	const replica = BigInt(settings.number("parallel_replica_offset"));
	let size = sample?.size ?? none;
	let offset = sample?.offset ?? none;
	if (isGreater(size, all) || isGreater(offset, all)) {
		const rows = estimate();
		if (isGreater(size, all)) size = shareOf(size, rows);
		if (isGreater(offset, all) && !isAll(size)) offset = shareOf(offset, rows);
	}
	if (isAll(size)) size = none;
	if (offset.numerator > 0n && size.numerator === 0n) {
		throw new DbError("ARGUMENT_OUT_OF_BOUND", "Sampling offset is incorrect because no sampling");
	}
	if (replicas > 1n && !samplingKey && replica > 0n) return undefined;
	const isShared = replicas > 1n && samplingKey !== undefined;
	if (size.numerator === 0n && !isShared) return { key, factor: 1 };

	const factor = size.numerator === 0n ? 1 : 1 / (Number(size.numerator) / Number(size.denominator));
	const { names, types } = samplingKey!;
	const [type] = types as [DataType];
	const universe = types.length === 1 ? universes[type.id] : undefined;
	if (!universe) {
		const text = `Invalid sampling column type in storage parameters: ${type.name}. Must be one unsigned integer type`;
		throw new DbError("ILLEGAL_TYPE_OF_COLUMN_FOR_FILTER", text);
	}
	if (isShared) {
		if (size.numerator === 0n) size = all;
		size = { numerator: size.numerator, denominator: size.denominator * replicas };
		offset = add(offset, { numerator: size.numerator * replica, denominator: size.denominator });
	}
	if (offset.numerator >= offset.denominator) return undefined;
	const end = add(offset, size);
	const lower = (offset.numerator * universe) / offset.denominator;
	const upper = (end.numerator * universe) / end.denominator;
	const hasUpper = end.numerator < end.denominator;
	if (hasUpper && lower === upper) return undefined;
	if (lower === 0n && !hasUpper) return { key, factor };

	const actions = samplingKey!.actions.clone();
	const column = actions.get(names[0]!);
	const conditions: ActionNode[] = [];
	const ofBounds = type.id === "bool" ? parseType("uint8") : type;
	const limit = (name: string, bound: bigint, rangeTo: (value: bigint | number) => Range): void => {
		const value = type.id === "uint64" ? bound : Number(bound);
		const constant = actions.addConstant(String(bound), ofBounds, ofBounds.columnOf([value]));
		conditions.push(actions.addFunction(findFunction(name)!, [column, constant]));
		const restricted = key.restrict(names[0]!, rangeTo(value));
		if (!restricted) throw new DbError("ILLEGAL_COLUMN", "Sampling column not in primary key");
		key = restricted;
	};
	if (lower > 0n) limit("greater_or_equals", lower, (value) => Range.from(value, true, false, ofBounds));
	if (hasUpper) limit("less", upper, (value) => Range.upTo(value, false, false, ofBounds));
	const condition = conditions.length > 1 ? actions.addFunction(findFunction("and")!, conditions) : conditions[0]!;
	actions.outputs = [condition];
	return { key, filter: { actions, column: condition.name }, factor };
}
