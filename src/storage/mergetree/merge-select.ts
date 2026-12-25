import { formatNode } from "../../parser/index.ts";
import type { TtlDescription } from "../table.ts";
import type { DataPart } from "./part.ts";
import { chooseTtl } from "./ttl-info.ts";

/** Parts next to each other in one partition, any run of which can be merged. */
export type PartRange = readonly DataPart[];

const MiB = 1024 * 1024;
/** Merges of at least this many parts for the size of the largest one are worth it. Less is enough for old parts, or if there are many. */
const base = 5;
const sizesToLowerBase = [Math.log(1 + MiB), Math.log(1 + 100 * 1024 * MiB)] as const;
const partsToLowerBase = [10, 50] as const;
const ageToLowerBase = 10;
const ageForLowestBase = [3600, 30 * 86_400] as const;
/** Merging has a cost even if the parts are small. */
const fixedCost = 5 * MiB;
/** Only this many of the last parts are looked at. */
const mostParts = 1000;

const mix = (from: number, to: number, share: number): number => from + (to - from) * share;
const shareOf = (value: number, min: number, max: number): number => (value <= min ? 0 : value >= max ? 1 : (value - min) / (max - min));

export interface MergeLimits {
	/** Bytes of all parts together; 0 for no limit. */
	readonly maxBytes: number;
	/** 0 for no limit. */
	readonly maxParts: number;
	/** Takes any two parts. */
	readonly aggressive: boolean;
	/** Seconds since 1970. */
	readonly now: number;
}

const ageOf = (part: DataPart, now: number): number => now - Math.floor(part.modified / 1000);

/** Finds the parts whose merge makes the number of parts smaller at the least cost. */
export function selectParts(ranges: readonly PartRange[], { maxBytes, maxParts, aggressive, now }: MergeLimits): PartRange {
	let best: PartRange = [];
	let bestScore = 0;
	const highestBase = aggressive ? 1 : base;

	const isWorthIt = (count: number, sum: number, largest: number, age: number, partsInRange: number): boolean => {
		const size = shareOf(Math.log(1 + sum), ...sizesToLowerBase);
		const byAge = shareOf(age, ageToLowerBase, mix(...ageForLowestBase, size));
		const lowered = mix(highestBase, 2, Math.min(1, byAge + shareOf(partsInRange, ...partsToLowerBase)));
		return (sum + count * fixedCost) / (largest + fixedCost) >= lowered;
	};

	for (const range of ranges) {
		const sizes = range.map((part) => part.bytes);
		const ages = range.map((part) => ageOf(part, now));
		for (let begin = Math.max(0, range.length - mostParts); begin < range.length; begin++) {
			let sum = sizes[begin]!;
			let largest = sum;
			let age = ages[begin]!;
			const before = begin === 0 ? 0 : sizes[begin - 1]!;
			for (let end = begin + 2; end <= range.length; end++) {
				if (maxParts > 0 && end - begin > maxParts) break;
				sum += sizes[end - 1]!;
				largest = Math.max(largest, sizes[end - 1]!);
				age = Math.min(age, ages[end - 1]!);
				if (maxBytes > 0 && sum > maxBytes) break;
				if (!isWorthIt(end - begin, sum, largest, age, range.length)) continue;

				let score = (sum + fixedCost * (end - begin)) / (end - begin - 1.9);
				// A result about as large as the part before it can be merged well with that one later.
				if (before > sum * 0.9) {
					const difference = Math.abs(Math.log2(sum / before));
					if (difference < 0.5) score *= mix(0.75, 1, difference / 0.5);
				}
				if (bestScore !== 0 && score >= bestScore) continue;
				bestScore = score;
				let last = end;
				while (last >= begin + 3 && sizes[last - 1]! < 0.01 * sum) last--;
				best = range.slice(begin, last);
			}
		}
	}
	return best;
}

export interface TtlSelection {
	/** Seconds since 1970. */
	readonly now: number;
	readonly maxBytes: number;
	/** When each partition may be merged again because of a `TTL`. The one that is chosen gets a new time. */
	readonly dueTimes: Map<string, number>;
	/** Seconds until then. */
	readonly pause: number;
	/** When something has to be done with a part, or 0. */
	readonly timeOf: (part: DataPart) => number;
	/** There is nothing left to do for the part. */
	readonly isDone: (part: DataPart) => boolean;
}

/** Finds the part whose time came first, and those next to it whose time has come too. */
export function selectExpired(ranges: readonly PartRange[], selection: TtlSelection): PartRange {
	const { now, maxBytes, dueTimes, pause, timeOf, isDone } = selection;
	let best: { range: PartRange; at: number; time: number } | undefined;
	for (const range of ranges) {
		if (range.length === 0 || (dueTimes.get(range[0]!.name.partition) ?? 0) > now) continue;
		for (const [at, part] of range.entries()) {
			const time = timeOf(part);
			if (time && !isDone(part) && (!best || time < best.time)) best = { range, at, time };
		}
	}
	if (!best || best.time > now) return [];
	const { range, at } = best;
	let total = 0;
	const fits = (part: DataPart | undefined): boolean => {
		if (!part) return false;
		const time = timeOf(part);
		if (!time || isDone(part) || time > now || (maxBytes > 0 && total > maxBytes)) return false;
		total += part.bytes;
		return true;
	};
	let begin = at;
	fits(range[at]);
	while (fits(range[begin - 1])) begin--;
	let end = at + 1;
	while (fits(range[end])) end++;
	dueTimes.set(range[0]!.name.partition, now + pause);
	return range.slice(begin, end);
}

/** Parts that have rows to remove. With `whole` only those that have nothing else. */
export const expiredRows = (whole: boolean): Pick<TtlSelection, "timeOf" | "isDone"> => ({
	timeOf: ({ content }) => (whole ? content.ttl.max : content.ttl.min),
	isDone: ({ content }) => !whole && !content.ttl.hasUnfinished,
});

/** Parts that have to be compressed in another way. */
export const oldCompression = (recompression: readonly TtlDescription[], now: number): Pick<TtlSelection, "timeOf" | "isDone"> => ({
	timeOf: ({ content }) => content.ttl.recompressionTime,
	isDone: ({ content }) => {
		const chosen = chooseTtl(recompression, content.ttl.recompression, now, true);
		return !chosen || (chosen.codec !== undefined && formatNode(chosen.codec) === formatNode(content.codec.expression));
	},
});
