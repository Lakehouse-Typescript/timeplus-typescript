import type { Settings } from "../../common/settings.ts";
import { type Bound, POSITIVE, toBound } from "./fields.ts";
import type { KeyCondition } from "./key-condition.ts";
import type { MarkRange } from "./marks.ts";
import type { DataPart } from "./part.ts";
import type { PartSchema } from "./schema.ts";

const divideUp = (a: number, b: number): number => Math.ceil(a / b);

/** A gap of no more marks than this is read too, since that is cheaper than to go to another place. */
export function marksForSeek(settings: Settings, { settings: storage }: PartSchema): number {
	const rows = divideUp(settings.number("merge_tree_min_rows_for_seek"), storage.number("index_granularity"));
	const granularity = storage.number("index_granularity_bytes");
	return granularity === 0 ? rows : Math.max(rows, divideUp(settings.number("merge_tree_min_bytes_for_seek"), granularity));
}

/** Collects ranges from left to right and joins those with small gaps between them. */
export class RangeList {
	readonly ranges: MarkRange[] = [];
	readonly #maxGap: number;

	constructor(maxGap: number) {
		this.#maxGap = maxGap;
	}

	add(range: MarkRange): void {
		const last = this.ranges.at(-1);
		if (last && range.begin - last.end <= this.#maxGap) this.ranges[this.ranges.length - 1] = { begin: last.begin, end: range.end };
		else this.ranges.push(range);
	}
}

/** Searches the primary index of one part for granules that can have rows that match. */
export class KeySearch {
	readonly #part: DataPart;
	readonly #key: KeyCondition | undefined;
	/** A condition on `_part_offset` and `_part`. */
	readonly #offset: KeyCondition | undefined;

	constructor(part: DataPart, key: KeyCondition, offset?: KeyCondition) {
		this.#part = part;
		this.#key = key.isUseless ? undefined : key;
		this.#offset = offset?.isUseless ? undefined : offset;
	}

	#keyAt(mark: number): Bound[] {
		return this.#part.primaryIndex.map((column) => toBound(column.get(mark)));
	}

	/** Gives nothing if no row can match, or else the range without the final mark, which only says where the last granule ends. */
	#check({ begin, end }: MarkRange): MarkRange | undefined {
		const { granularity, name } = this.#part;
		if (this.#key) {
			const isOpen = end === granularity.marks && !granularity.hasFinalMark;
			if (end === granularity.marks && !isOpen) end--;
			const left = this.#keyAt(begin);
			const right = isOpen ? left.map((): Bound => POSITIVE) : this.#keyAt(end);
			if (!this.#key.mayBeTrueBetween(left, right)) return undefined;
		}
		if (this.#offset) {
			const first = granularity.start(begin);
			const last = granularity.start(end) - 1;
			if (first > last) return undefined;
			const part = name.toString();
			if (!this.#offset.mayBeTrueBetween([BigInt(first), part], [BigInt(last), part])) return undefined;
		}
		return { begin, end };
	}

	/** Splits ranges for as long as they can have rows that match. */
	#exclude(settings: Settings): MarkRange[] {
		const found = new RangeList(marksForSeek(settings, this.#part.schema));
		const pieces = settings.number("merge_tree_coarse_index_granularity");
		const stack: MarkRange[] = [{ begin: 0, end: this.#part.granularity.marks }];
		for (let next = stack.pop(); next; next = stack.pop()) {
			const range = this.#check(next);
			if (!range) continue;
			const { begin, end } = range;
			if (end <= begin + 1) {
				if (end > begin) found.add(range);
				continue;
			}
			const step = Math.floor((end - begin - 1) / pieces) + 1;
			let right = end;
			for (; right > begin + step; right -= step) stack.push({ begin: right - step, end: right });
			stack.push({ begin, end: right });
		}
		return found.ranges;
	}

	/** Finds both ends of the only range that can have rows that match. */
	#bisect(): MarkRange[] {
		const { marks } = this.#part.granularity;
		let left = 0;
		let right = marks;
		while (left + 1 < right) {
			const middle = (left + right) >>> 1;
			if (this.#check({ begin: 0, end: middle })) right = middle;
			else left = middle;
		}
		const begin = left;
		right = marks;
		while (left + 1 < right) {
			const middle = (left + right) >>> 1;
			if (this.#check({ begin: middle, end: marks })) left = middle;
			else right = middle;
		}
		const range = begin < right ? this.#check({ begin, end: right }) : undefined;
		return range ? [range] : [];
	}

	ranges(settings: Settings): MarkRange[] {
		const { granules, marks } = this.#part.granularity;
		if (marks === 0) return [];
		if (!this.#key && !this.#offset) return [{ begin: 0, end: granules }];
		const isOneRange = (condition: KeyCondition | undefined): boolean => !condition || condition.isOneRange;
		return isOneRange(this.#key) && isOneRange(this.#offset) ? this.#bisect() : this.#exclude(settings);
	}
}
