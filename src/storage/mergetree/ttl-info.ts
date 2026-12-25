import { bytesToString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import type { TtlDescription } from "../table.ts";

/** When the first and when the last row expires, in seconds since 1970; 0 if none does. */
export class TtlTimes {
	min = 0;
	max = 0;
	/** The part has no rows left that this applies to, so there is no need to look at it again. */
	finished = false;

	addTime(time: number): void {
		if (time && (!this.min || time < this.min)) this.min = time;
		if (time > this.max) this.max = time;
	}

	merge(other: TtlTimes): void {
		if (other.min && (!this.min || other.min < this.min)) this.min = other.min;
		this.max = Math.max(this.max, other.max);
		this.finished &&= other.finished;
	}
}

type ByExpression = Map<string, TtlTimes>;
const groups = ["columns", "moves", "recompression", "group_by", "rows_where"] as const;
export type TtlGroup = (typeof groups)[number];

interface TimesJson {
	min: number;
	max: number;
	finished?: number;
	name?: string;
	expression?: string;
}

function fromJson(json: TimesJson): TtlTimes {
	const times = new TtlTimes();
	times.min = json.min;
	times.max = json.max;
	times.finished = json.finished === 1;
	return times;
}

const quote = (text: string): string => `"${text.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
const print = ({ min, max, finished }: TtlTimes): string => `"min":${min},"max":${max},"finished":${finished ? 1 : 0}`;
const sorted = (map: ByExpression): [string, TtlTimes][] => [...map].sort(([a], [b]) => (a < b ? -1 : 1));

/** Times of all `TTL` of a table for the rows of one part: `ttl.txt`. */
export class PartTtl {
	readonly table = new TtlTimes();
	readonly columns: ByExpression = new Map();
	readonly moves: ByExpression = new Map();
	readonly recompression: ByExpression = new Map();
	readonly group_by: ByExpression = new Map();
	readonly rows_where: ByExpression = new Map();
	/** The first and the last time at which rows can be removed; 0 if there is none. */
	min = 0;
	max = 0;

	/** Adds the times of rows that expire. */
	addPartTimes({ min, max }: TtlTimes): void {
		if (min && (!this.min || min < this.min)) this.min = min;
		if (max && (!this.max || max > this.max)) this.max = max;
	}

	merge(other: PartTtl): void {
		for (const group of groups) {
			for (const [name, times] of other[group]) {
				const mine = this[group].get(name) ?? new TtlTimes();
				this[group].set(name, mine);
				mine.merge(times);
				if (group !== "moves" && group !== "recompression") this.addPartTimes(times);
			}
		}
		this.table.merge(other.table);
		this.addPartTimes(this.table);
	}

	/** Makes these the times that another thread knows. Objects from there have no methods. */
	take(other: PartTtl): void {
		for (const group of groups) {
			this[group].clear();
			for (const [name, times] of other[group]) this[group].set(name, Object.assign(new TtlTimes(), times));
		}
		Object.assign(this.table, other.table);
		this.min = other.min;
		this.max = other.max;
	}

	get empty(): boolean {
		return !this.min && this.moves.size === 0 && this.recompression.size === 0;
	}

	/** The first time at which all rows are to be compressed in another way, or 0. */
	get recompressionTime(): number {
		let least = Number.POSITIVE_INFINITY;
		for (const { max } of this.recompression.values()) if (max !== 0) least = Math.min(least, max);
		return least === Number.POSITIVE_INFINITY ? 0 : least;
	}

	get hasUnfinished(): boolean {
		return !this.table.finished || groups.some((group) => [...this[group].values()].some(({ finished }) => !finished));
	}

	write(): string {
		const sections: string[] = [];
		if (this.columns.size > 0) {
			sections.push(`"columns":[${sorted(this.columns).map(([name, times]) => `{"name":${quote(name)},${print(times)}}`)}]`);
		}
		if (this.table.min) sections.push(`"table":{${print(this.table)}}`);
		for (const group of ["moves", "recompression", "group_by", "rows_where"] as const) {
			if (this[group].size === 0) continue;
			sections.push(`"${group}":[${sorted(this[group]).map(([name, times]) => `{"expression":${quote(name)},${print(times)}}`)}]`);
		}
		return `ttl format version: 1\n{${sections.join(",")}}`;
	}

	static read(bytes: Uint8Array): PartTtl {
		const text = bytesToString(bytes);
		const match = /^ttl format version: (\d+)\n/.exec(text);
		if (!match) throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", "Cannot parse input: expected 'ttl format version: '");
		if (match[1] !== "1") throw new DbError("UNKNOWN_FORMAT", `Unknown ttl format version: ${match[1]}`);
		const json = JSON.parse(text.slice(match[0].length)) as { table?: TimesJson } & { [K in TtlGroup]?: TimesJson[] };
		const result = new PartTtl();
		if (json.table) {
			result.table.merge(fromJson(json.table));
			result.table.finished = json.table.finished === 1;
			result.addPartTimes(result.table);
		}
		for (const group of groups) {
			for (const element of json[group] ?? []) {
				const times = fromJson(element);
				result[group].set((element.name ?? element.expression)!, times);
				if (group !== "moves" && group !== "recompression") result.addPartTimes(times);
			}
		}
		return result;
	}
}

/** The one of several `TTL` that came into force last at `now`, counting a part as expired from its first or from its last row on. */
export function chooseTtl(
	descriptions: readonly TtlDescription[],
	times: ReadonlyMap<string, TtlTimes>,
	now: number,
	useMax: boolean,
): TtlDescription | undefined {
	let best: TtlDescription | undefined;
	let bestTime = 0;
	for (const description of descriptions) {
		const known = times.get(description.column);
		if (!known) continue;
		const time = useMax ? known.max : known.min;
		if (time > now || time < bestTime) continue;
		best = description;
		bestTime = time;
	}
	return bestTime ? best : undefined;
}
