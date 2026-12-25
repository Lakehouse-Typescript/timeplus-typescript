import { dayCount, dayIndex, daysFromCivil, epochIndex, indexOfDate, lastIndex, maxYear, secondsPerDay } from "./days.ts";
import { DbError } from "./errors.ts";
import { zoneData, zoneRules, zoneSteps } from "./time-zone-data.ts";

/** Changes of the offset are kept in steps of 15 minutes, as in Proton. What lies between is rounded. */
const changeUnit = 900;

/** When the offset from UTC changes: the time, the offset before and the offset after. */
interface Transitions {
	readonly first: number;
	readonly times: number[];
	readonly offsets: number[];
}

let sources: Map<string, string> | undefined;

function zoneSources(): Map<string, string> {
	if (!sources) {
		sources = new Map();
		for (const line of zoneData) {
			const space = line.indexOf(" ");
			for (const name of line.slice(0, space).split(",")) sources.set(name, line.slice(space + 1));
		}
	}
	return sources;
}

/** The names of all time zones, in order. */
export function timeZoneNames(): string[] {
	return [...zoneSources().keys()].sort();
}

const alphabet = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i))
	.filter((char) => char !== '"' && char !== "\\")
	.join("");
let steps: (readonly [seconds: number, change: number])[] | undefined;

/** Steps have one character if they are among the first ones, and else two. */
function readSteps(codes: string): (readonly [seconds: number, change: number])[] {
	steps ??= zoneSteps.split(" ").map((step) => {
		const sign = Math.max(step.indexOf("+"), step.indexOf("-", 1));
		return [Number.parseInt(step.slice(0, sign), 36), Number.parseInt(step.slice(sign), 36)];
	});
	const size = alphabet.length;
	const short = size - Math.ceil((steps.length - size) / (size - 1));
	const result = [];
	for (let i = 0; i < codes.length; i++) {
		const code = alphabet.indexOf(codes[i]!);
		result.push(steps[code < short ? code : short + (code - short) * size + alphabet.indexOf(codes[++i]!)]!);
	}
	return result;
}

/** Seconds since 1970 of a change such as "02:00 on the second Sunday of March", not counting the offset. Week 5 is the last one. */
function ruleTime(year: number, month: number, week: number, weekday: number, seconds: number): number {
	const first = daysFromCivil(year, month, 1);
	let day = first + ((weekday - ((first + 4) % 7) + 7) % 7) + (week - 1) * 7;
	const next = month === 12 ? daysFromCivil(year + 1, 1, 1) : daysFromCivil(year, month + 1, 1);
	while (day >= next) day -= 7;
	return day * secondsPerDay + seconds;
}

function readTransitions(source: string): Transitions {
	const [first, rule, codes = ""] = source.split(" ");
	const times: number[] = [];
	const offsets: number[] = [];
	let time = Date.UTC(1899, 11, 30) / 1000;
	let offset = Number(first);
	for (const [seconds, change] of readSteps(codes)) {
		times.push((time += seconds));
		offsets.push((offset += change));
	}
	const numbers = zoneRules[Number(rule)]!.split(" ").map(Number);
	if (numbers.length === 10) {
		const [standard, other, ...change] = numbers as [number, number, number, number, number, number, number, number, number, number];
		const start = times.length > 0 ? new Date(time * 1000).getUTCFullYear() : 1900;
		for (let year = start; year <= maxYear + 1; year++) {
			const changes = [
				[ruleTime(year, change[0], change[1], change[2], change[3]) - standard, other],
				[ruleTime(year, change[4], change[5], change[6], change[7]) - other, standard],
			] as [number, number][];
			for (const [at, next] of changes.sort((a, b) => a[0] - b[0])) {
				if (at <= time) continue;
				times.push(at);
				offsets.push(next);
			}
		}
	}
	return { first: Number(first), times, offsets };
}

/** The offset of names such as `Fixed/UTC+05:30:00`. */
function fixedOffset(name: string): number | undefined {
	if (name === "UTC" || name === "UTC0") return 0;
	const match = /^Fixed\/UTC([+-])(\d\d):(\d\d):(\d\d)$/.exec(name);
	if (!match) return undefined;
	const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4]);
	if (seconds > secondsPerDay) return undefined;
	return match[1] === "-" ? -seconds : seconds;
}

const zones = new Map<string, TimeZone>();

/**
 * A time zone as Proton sees it: a table of days with at most one change of the offset on each.
 *
 * Times are seconds since 1970-01-01 00:00:00 UTC. Days are given by their index, see days.ts. Times before 1900 and after 2299 belong to the
 * first and the last day.
 */
export class TimeZone {
	readonly name: string;
	/** The offset when 1970 began. */
	readonly epochOffset: number;
	/** True if all days since 1970 start at a whole hour or minute of UTC, so that rounding needs no table. */
	readonly wholeHours: boolean;
	readonly wholeMinutes: boolean;
	/** Offset from UTC at the start of each day. */
	readonly #offsets = new Int32Array(dayCount);
	/** The change of the offset on a day, and how long after the start of the day it is, both in units of 15 minutes. */
	readonly #changes = new Int8Array(dayCount);
	readonly #changeTimes = new Uint8Array(dayCount);

	/** Stretches of time with the same difference between UTC and what the clock shows. */
	#stretchStarts: Float64Array | undefined;
	#stretchOffsets: Int32Array | undefined;
	/** The stretch found by {@link seek}: from when until when, and what to add to get the time on the clock. */
	from = 0;
	until = 0;
	offset = 0;

	private constructor(name: string, transitions: Transitions) {
		this.name = name;
		const { wholeHours, wholeMinutes } = this.#fill(transitions);
		this.wholeHours = wholeHours;
		this.wholeMinutes = wholeMinutes;
		this.epochOffset = 0;
		const { first, times, offsets } = transitions;
		const epoch = this.dayStart(epochIndex);
		this.epochOffset = first;
		for (let i = 0; i < times.length && times[i]! <= epoch; i++) this.epochOffset = offsets[i]!;
	}

	/** The time zone with a name; throws if there is none. */
	static get(name: string): TimeZone {
		let zone = zones.get(name);
		if (!zone) {
			const fixed = fixedOffset(name);
			const source = zoneSources().get(name);
			if (fixed !== undefined) zone = new TimeZone(name, { first: fixed, times: [], offsets: [] });
			else if (source) zone = new TimeZone(name, readTransitions(source));
			else throw new DbError("BAD_ARGUMENTS", `Cannot load time zone ${name}`);
			zones.set(name, zone);
		}
		return zone;
	}

	static exists(name: string): boolean {
		return zones.has(name) || fixedOffset(name) !== undefined || zoneSources().has(name);
	}

	/** A time zone without a name that is always `seconds` east of UTC. */
	static fixed(seconds: number): TimeZone {
		return new TimeZone("", { first: seconds, times: [], offsets: [] });
	}

	/** Fills the table of days. */
	#fill({ first, times, offsets }: Transitions): { wholeHours: boolean; wholeMinutes: boolean } {
		const count = times.length;
		const before = (i: number) => (i === 0 ? first : offsets[i - 1]!);
		let wholeHours = true;
		let wholeMinutes = true;
		const check = (start: number) => {
			if (start > 0 && start % 3600 !== 0) wholeHours = false;
			if (start > 0 && start % 60 !== 0) wholeMinutes = false;
		};
		// The first transition that ends after the start of the day on the clock, and the first one at or after the start of the day.
		let next = 0;
		let coming = 0;
		for (let index = 0; index < dayCount; index++) {
			const clock = (index - epochIndex) * secondsPerDay;
			while (next < count && times[next]! + offsets[next]! <= clock) next++;
			let start = clock - before(next);
			if (next < count && clock >= times[next]! + before(next)) {
				// The clock skips the start of the day.
				const after = clock - offsets[next]!;
				start = times[next]! < after ? after : clock - before(next);
			} else if (next > 0 && clock < times[next - 1]! + before(next - 1)) {
				// The start of the day happens twice. The second one counts, unless the change is right on it.
				const after = clock - offsets[next - 1]!;
				start = times[next - 1]! < after ? after : clock - before(next - 1);
			}
			this.#offsets[index] = clock - start;
			check(start);
			while (coming < count && times[coming]! < start) coming++;
			const from = coming < count ? times[coming]! + before(coming) : 0;
			const to = coming < count ? times[coming]! + offsets[coming]! : 0;
			const ends = clock + secondsPerDay;
			if (from === to || !((from >= clock && from < ends) || (to >= clock && to < ends))) {
				// After an ordinary day, all days are like it until shortly before the next transition.
				const ahead = Math.min(times[next] ?? Number.POSITIVE_INFINITY, times[coming] ?? Number.POSITIVE_INFINITY);
				const same = Math.min(dayCount, Math.floor(ahead / secondsPerDay) + epochIndex - 1);
				if (start === clock - before(next) && same > index + 1) {
					this.#offsets.fill(clock - start, index + 1, same);
					index = same - 1;
					check(this.dayStart(index));
				}
				continue;
			}
			const change = Math.trunc((to - from) / changeUnit);
			const at = Math.trunc((from - clock) / changeUnit) & 0xff;
			this.#changes[index] = Math.max(-96, Math.min(96, change));
			this.#changeTimes[index] = at + this.#changes[index]! < 0 ? -this.#changes[index]! : at;
		}
		return { wholeHours, wholeMinutes };
	}

	/** Time at which a day starts. */
	dayStart(index: number): number {
		return (index - epochIndex) * secondsPerDay - this.#offsets[index]!;
	}

	/** Like {@link dayStart}, but days that start before 1970 become the first one that does not. */
	dayStartSince1970(index: number): number {
		const start = this.dayStart(index);
		if (start >= 0) return start;
		for (let next = index + 1; ; next++) {
			const later = this.dayStart(next);
			if (later >= 0) return later;
		}
	}

	/** Index of the day that has a time. */
	dayAt(time: number): number {
		const guess = Math.floor(time / secondsPerDay) + epochIndex;
		if (guess < 0) return 0;
		if (guess >= dayCount) return lastIndex;
		if (time >= this.dayStart(guess)) return guess === lastIndex || time < this.dayStart(guess + 1) ? guess : guess + 1;
		return guess === 0 ? 0 : guess - 1;
	}

	/** By how much the offset changes on a day, and how long after its start. Both are 0 on most days. */
	changeOn(index: number): number {
		return this.#changes[index]! * changeUnit;
	}

	changeTimeOn(index: number): number {
		return this.#changeTimes[index]! * changeUnit;
	}

	/** Seconds that the clock shows since the start of the day `index`, which is the day of `time`. Can be more than a day. */
	clockOn(index: number, time: number): number {
		const passed = time - this.dayStart(index);
		return passed >= this.changeTimeOn(index) ? passed + this.changeOn(index) : passed;
	}

	/** Time when the clock shows `seconds` on a day: the later one if there are two, and beyond the gap if there is none. */
	timeOn(index: number, seconds: number): number {
		return this.dayStart(index) + (seconds >= this.changeTimeOn(index) ? seconds - this.changeOn(index) : seconds);
	}

	/** Like {@link timeOn} with a day number. */
	toUtc(day: number, secondOfDay: number): number {
		return this.timeOn(dayIndex(day), secondOfDay);
	}

	/** Time of a date and a time of the day, as in text. */
	makeTime(year: number, month: number, day: number, hour: number, minute: number, second: number): number {
		return this.timeOn(indexOfDate(year, month, day), hour * 3600 + minute * 60 + second);
	}

	/** Seconds east of UTC that `timezone_offset` gives. */
	offsetAt(time: number): number {
		const index = this.dayAt(time);
		const start = this.dayStart(index);
		let offset = (start - this.dayStart(epochIndex)) % secondsPerDay;
		offset = offset > 43200 ? secondsPerDay - offset : -offset;
		if (this.changeOn(index) !== 0 && time >= start + this.changeTimeOn(index)) offset += this.changeOn(index);
		return offset + this.epochOffset;
	}

	#findStretches(): Float64Array {
		const starts: number[] = [];
		const offsets: number[] = [];
		const add = (start: number, offset: number) => {
			if (offsets.length > 0 && offsets[offsets.length - 1] === offset) return;
			starts.push(start);
			offsets.push(offset);
		};
		for (let index = 0; index < dayCount; index++) {
			const offset = this.#offsets[index]!;
			if (this.#changes[index] === 0 && offset === offsets[offsets.length - 1] && offset === this.#offsets[index + 1]) continue;
			const start = this.dayStart(index);
			const end = index === lastIndex ? start + secondsPerDay : this.dayStart(index + 1);
			if (end === start) continue;
			const clock = (index - epochIndex) * secondsPerDay;
			const change = this.changeOn(index);
			// If the day goes on after 24:00, the hour 23 repeats.
			const extend = (from: number, to: number, offset: number) => {
				if (to <= from) return;
				add(from, offset);
				for (let late = clock + secondsPerDay - offset; late < to; late += 3600) {
					offset -= 3600;
					if (late > from) add(late, offset);
					else offsets[offsets.length - 1] = offset;
				}
			};
			if (change === 0) extend(start, end, clock - start);
			else {
				const at = start + this.changeTimeOn(index);
				extend(start, Math.min(at, end), clock - start);
				extend(at, end, clock - start + change);
			}
		}
		starts.push(this.dayStart(lastIndex) + secondsPerDay);
		this.#stretchOffsets = Int32Array.from(offsets);
		return (this.#stretchStarts = Float64Array.from(starts));
	}

	/**
	 * Finds the stretch of a time and leaves it in {@link from}, {@link until} and {@link offset}: for all times in between, `time + offset` is
	 * what the clock shows, in seconds since 1970-01-01 00:00:00 on the clock. Loops over rows copy these and call this only when a time is
	 * outside. Returns false for times before 1900 and after 2299, which have no stretch.
	 */
	seek(time: number): boolean {
		const starts = this.#stretchStarts ?? this.#findStretches();
		let low = 0;
		let high = starts.length - 1;
		if (time < starts[0]! || time >= starts[high]!) {
			this.from = 0;
			this.until = 0;
			this.offset = 0;
			return false;
		}
		while (high - low > 1) {
			const middle = (low + high) >> 1;
			if (starts[middle]! <= time) low = middle;
			else high = middle;
		}
		this.from = starts[low]!;
		this.until = starts[low + 1]!;
		this.offset = this.#stretchOffsets![low]!;
		return true;
	}
}
