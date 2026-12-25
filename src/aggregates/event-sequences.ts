/** Functions that look for a sequence of events in time: `retention`, `window_funnel`, `sequence_match` and `sequence_count`. */
import type { ArrayBuilder, Column, ColumnBuilder, ColumnVector } from "../columns/index.ts";
import { type ByteReader, type ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { unstableSort } from "../processors/sort/unstable.ts";
import { ArrayType, type DataType, types } from "../types/index.ts";
import {
	BoundAggregate,
	type Call,
	defineAggregate,
	getString,
	getUnsigned,
	illegalType,
	noParameters,
	type RowStep,
	wrongCount,
} from "./support.ts";
import { NumberList, type NumberValue, numberKindOf } from "./value-list.ts";

const MAX_EVENTS = 32;

export const isCondition = ({ id }: DataType): boolean => id === "uint8" || id === "bool";

/** Whether a type can say when something happened. */
export const isTime = ({ id }: DataType): boolean => /^(uint\d+|date|datetime)$/.test(id);

function checkConditions({ name, types: [, ...conditions] }: Call): void {
	conditions.forEach((type, i) => {
		if (!isCondition(type))
			illegalType(`Illegal type ${type.name} of argument ${i + 2} of aggregate function ${name}, must be uint8 or bool`);
	});
}

const flags = (column: Column): Uint8Array => (column as ColumnVector).data as Uint8Array;

/** For each row, a bit for each of the columns that is not zero. */
function eventBits(columns: readonly Column[]): Uint32Array {
	const bits = new Uint32Array(columns[0]!.size);
	columns.forEach((column, i) => {
		const data = flags(column);
		for (let row = 0; row < bits.length; row++) if (data[row] !== 0) bits[row]! |= 1 << i;
	});
	return bits;
}

/** `retention(event, …)`: whether there was the first event, and the others together with the first. */
class RetentionFunction extends BoundAggregate<{ events: number }> {
	readonly resultType: DataType = new ArrayType(types.uint8);

	create(): { events: number } {
		return { events: 0 };
	}

	bind(args: readonly Column[]): RowStep<{ events: number }> {
		const bits = eventBits(args);
		return (state, row) => {
			state.events |= bits[row]!;
		};
	}

	merge(state: { events: number }, other: { events: number }): void {
		state.events |= other.events;
	}

	result({ events }: { events: number }, output: ColumnBuilder): void {
		const array = output as ArrayBuilder;
		for (let i = 0; i < this.argumentTypes.length; i++) array.data.append((events & 1) === 1 ? (events >>> i) & 1 : 0);
		array.commit();
	}

	serialize({ events }: { events: number }, output: ByteWriter): void {
		output.u32(events);
	}

	deserialize(input: ByteReader): { events: number } {
		return { events: input.u32() };
	}
}

/** Events in the order in which they came, or sorted by time. */
interface Events {
	times: NumberList;
	/** What happened. */
	marks: NumberList;
	sorted: boolean;
}

abstract class EventsFunction extends BoundAggregate<Events> {
	create(): Events {
		return { times: new NumberList(numberKindOf(this.argumentTypes[0]!)), marks: new NumberList("u32"), sorted: true };
	}

	/** Writes an event as Proton lays it out: `window_funnel` has numbers of events and the others have bits. */
	protected abstract writeMark(mark: number, output: ByteWriter): void;
	protected abstract readMark(input: ByteReader): number;

	serialize({ times, marks, sorted }: Events, output: ByteWriter): void {
		output.u8(sorted ? 1 : 0);
		output.u64(BigInt(times.size));
		for (let i = 0; i < times.size; i++) {
			times.writeAt(i, output);
			this.writeMark(marks.get(i) as number, output);
		}
	}

	deserialize(input: ByteReader): Events {
		const state = this.create();
		state.sorted = input.u8() !== 0;
		const size = Number(input.u64());
		for (let i = 0; i < size; i++) {
			state.times.readNext(input);
			state.marks.push(this.readMark(input));
		}
		return state;
	}

	override clone(state: Events): Events {
		return { ...state, times: state.times.clone(), marks: state.marks.clone() };
	}
}

function reorder(events: Events, order: Uint32Array): void {
	const { times, marks } = events;
	events.times = new NumberList(times.kind, order.length);
	events.marks = new NumberList(marks.kind, order.length);
	for (const from of order) {
		events.times.push(times.get(from));
		events.marks.push(marks.get(from));
	}
}

const FUNNEL_OPTIONS = ["strict_deduplication", "strict_order", "strict_increase"];

/** `window_funnel(window, option, …)(time, event, …)`: how many of the events came one after the other within the time of the window. */
class WindowFunnelFunction extends EventsFunction {
	readonly resultType = types.uint8;
	readonly #window: bigint;
	readonly #size: number;
	readonly #options: ReadonlySet<string>;

	constructor({ name, types: argumentTypes, parameters }: Call) {
		super(name, argumentTypes, parameters);
		this.#window = getUnsigned(parameters[0]!);
		this.#size = argumentTypes.length - 1;
		this.#options = new Set(
			parameters.slice(1).map((parameter) => {
				const option = getString(parameter);
				if (option === "strict") fail("BAD_ARGUMENTS", `strict is replaced with strict_deduplication in Aggregate function ${name}`);
				if (!FUNNEL_OPTIONS.includes(option)) fail("BAD_ARGUMENTS", `Aggregate function ${name} doesn't support a parameter: ${option}`);
				return option;
			}),
		);
	}

	bind([time, ...conditions]: readonly Column[]): RowStep<Events> {
		const bits = eventBits(conditions);
		const hasOrder = this.#options.has("strict_order");
		return (state, row) => {
			const events = bits[row]!;
			if (events === 0 && !hasOrder) return;
			const { times, marks } = state;
			const value = time!.get(row) as NumberValue;
			const add = (event: number) => {
				if (state.sorted && times.size > 0) {
					const last = times.get(times.size - 1);
					state.sorted = last === value ? (marks.get(marks.size - 1) as number) <= event : last <= value;
				}
				times.push(value);
				marks.push(event);
			};
			if (events === 0) add(0);
			for (let i = this.#size; i > 0; i--) if ((events >>> (i - 1)) & 1) add(i);
		};
	}

	merge(state: Events, other: Events): void {
		if (other.times.size === 0) return;
		state.times.pushAll(other.times);
		state.marks.pushAll(other.marks);
		state.sorted = false;
		sortFunnel(state);
	}

	result(state: Events, output: ColumnBuilder): void {
		output.append(this.#level(state));
	}

	#level(state: Events): number {
		const size = this.#size;
		const isStrict = this.#options.has("strict_order");
		const isUnique = this.#options.has("strict_deduplication");
		const isIncreasing = this.#options.has("strict_increase");
		if (state.times.size === 0) return 0;
		if (!isStrict && size === 1) return 1;
		sortFunnel(state);
		const { times, marks } = state;
		// for each event, when the sequence that leads to it began and when the event itself was
		const starts = new Array<NumberValue | undefined>(size);
		const lasts = new Array<NumberValue>(size);
		const addWindow = windowAdder(this.#window, 64);
		let hasFirst = false;
		for (let i = 0; i < times.size; i++) {
			const event = (marks.get(i) as number) - 1;
			const time = times.get(i);
			if (event === -1) {
				if (hasFirst) break;
				continue;
			}
			if (event === 0) {
				starts[0] = lasts[0] = asWord(time);
				hasFirst = true;
				continue;
			}
			if (isUnique && starts[event] !== undefined) return marks.get(i - 1) as number;
			const start = starts[event - 1];
			if (start === undefined) {
				if (isStrict && hasFirst) return starts.findIndex((value) => value === undefined);
				continue;
			}
			if (time > addWindow(start) || (isIncreasing && lasts[event - 1]! >= time)) continue;
			starts[event] = start;
			lasts[event] = asWord(time);
			if (event + 1 === size) return size;
		}
		for (let event = size; event > 0; event--) if (starts[event - 1] !== undefined) return event;
		return 0;
	}

	protected writeMark(mark: number, output: ByteWriter): void {
		output.u8(mark);
	}

	protected readMark(input: ByteReader): number {
		return input.u8();
	}
}

/** Times are held with 64 bits while Proton looks for sequences. */
const asWord = (time: NumberValue): NumberValue => (typeof time === "bigint" ? BigInt.asUintN(64, time) : time);

/** Gives the function that adds an interval to a time. The sum wraps around at `bits`. */
function windowAdder(interval: bigint, bits: number): (time: NumberValue) => NumberValue {
	const number = Number(interval);
	const isSafe = Number.isSafeInteger(number + 2 ** 32);
	return (time) => (isSafe && typeof time === "number" ? time + number : BigInt.asUintN(bits, BigInt(time) + interval));
}

/** Sorts by time and then by event. */
function sortFunnel(state: Events): void {
	if (state.sorted) return;
	state.sorted = true;
	const { times, marks } = state;
	const { size } = times;
	if (typeof times.get(0) === "number") {
		// both fit into one float
		const keys = new Float64Array(size);
		for (let i = 0; i < size; i++) keys[i] = (times.get(i) as number) * 64 + (marks.get(i) as number);
		keys.sort();
		for (let i = 0; i < size; i++) {
			const key = keys[i]!;
			times.set(i, Math.floor(key / 64));
			marks.set(i, key % 64);
		}
		return;
	}
	const compare = (a: number, b: number): number => {
		const x = times.get(a);
		const y = times.get(b);
		return x < y ? -1 : x > y ? 1 : (marks.get(a) as number) - (marks.get(b) as number);
	};
	reorder(state, new Uint32Array(size).map((_, i) => i).sort(compare));
}

/** What a part of a pattern stands for: an event, any event, any number of events, or a condition for the time since the event before. */
type Action =
	| { readonly kind: "event"; readonly event: number }
	| { readonly kind: "any" | "many" }
	| { readonly kind: TimeKind; readonly isZero: boolean; readonly add: (time: NumberValue) => NumberValue };

const timeKinds = ["<=", "<", ">=", ">", "=="] as const;
type TimeKind = (typeof timeKinds)[number];

/** A state of the automaton for patterns without times. */
interface Step {
	/** The event that leads to the next state, or -1 for any event. */
	next?: number;
	/** Whether any event leads to the same state again. */
	loops: boolean;
}

interface Pattern {
	readonly actions: readonly Action[];
	readonly steps: readonly Step[];
	readonly hasTime: boolean;
	/** The events that the pattern has. */
	readonly events: number;
}

function parsePattern(text: string, eventCount: number, timeBits: number): Pattern {
	const actions: Action[] = [{ kind: "many" }];
	const steps: Step[] = [{ loops: true }];
	let hasTime = false;
	let events = 0;
	let at = 0;
	const syntaxError = (message: string) => fail("SYNTAX_ERROR", `${message} '${text.slice(at)}' at position ${at}`);
	const match = (part: string): boolean => {
		const isHere = text.startsWith(part, at);
		if (isHere) at += part.length;
		return isHere;
	};
	const number = (): bigint => {
		// Proton stops where one more digit would be too much for 64 bits
		const found = /\+?\d*/y;
		found.lastIndex = at;
		let digits = found.exec(text)![0];
		while (digits !== "" && BigInt(`0${digits.replace("+", "")}`) >= 1n << 64n) digits = digits.slice(0, -1);
		if (digits === "") syntaxError("Could not parse number");
		at += digits.length;
		return BigInt(`0${digits.replace("+", "")}`);
	};
	while (at < text.length) {
		if (match("(?")) {
			if (match("t")) {
				const kind = timeKinds.find(match);
				if (!kind) return syntaxError("Unknown time condition");
				const interval = number();
				if (!/^(event|any|many)$/.test(actions[actions.length - 1]!.kind)) {
					fail("BAD_ARGUMENTS", "Temporal condition should be preceded by an event condition");
				}
				hasTime = true;
				actions.push({ kind, isZero: interval === 0n, add: windowAdder(interval, timeBits) });
			} else {
				const event = number();
				if (event > eventCount) fail("BAD_ARGUMENTS", `Event number ${event} is out of range`);
				if (event === 0n) {
					throw new DbError(
						"STD_EXCEPTION",
						"std::exception. Code: 1001, type: std::out_of_range, e.what() = bitset set argument out of range",
					);
				}
				const index = Number(event) - 1;
				actions.push({ kind: "event", event: index });
				steps[steps.length - 1]!.next = index;
				steps.push({ loops: false });
				events |= 1 << index;
			}
			if (!match(")")) syntaxError("Expected closing parenthesis, found");
		} else if (match(".*")) {
			actions.push({ kind: "many" });
			steps[steps.length - 1]!.loops = true;
		} else if (match(".")) {
			actions.push({ kind: "any" });
			steps[steps.length - 1]!.next = -1;
			steps.push({ loops: false });
		} else syntaxError("Could not parse pattern, unexpected starting symbol");
	}
	return { actions, steps, hasTime, events };
}

/** Whether events match a pattern without times. */
function matchSteps(steps: readonly Step[], { marks }: Events): boolean {
	const last = steps.length - 1;
	let active = new Uint8Array(steps.length);
	let next = new Uint8Array(steps.length);
	active[0] = 1;
	for (let i = 0, count = 1; i < marks.size && count > 0 && active[last] === 0; i++) {
		const events = marks.get(i) as number;
		count = 0;
		next.fill(0);
		for (let step = 0; step <= last; step++) {
			if (active[step] === 0) continue;
			const { next: event, loops } = steps[step]!;
			if (event !== undefined && (event < 0 || (events >>> event) & 1)) {
				next[step + 1] = 1;
				count++;
			}
			if (loops) {
				next[step] = 1;
				count++;
			}
		}
		[active, next] = [next, active];
	}
	return active[last] === 1;
}

const MAX_ITERATIONS = 1000000;

/** Looks for a pattern from an event on. Gives the place after it, negated and less one if the pattern was not found. */
function matchActions(actions: readonly Action[], { times, marks }: Events, first: number): number {
	const end = times.size;
	let action = 0;
	let event = first;
	// the event from which times are counted
	let base = first;
	const back: number[] = [];
	const goBack = (): boolean => {
		while (back.length > 0) {
			base = back.pop()!;
			event = back.pop()! + 1;
			action = back.pop()!;
			if (event !== end) return true;
		}
		return false;
	};
	for (let i = 1; action < actions.length && event < end; i++) {
		const current = actions[action]!;
		if (current.kind === "event") {
			if (((marks.get(event) as number) >>> current.event) & 1) {
				base = event++;
				action++;
			} else if (!goBack()) break;
		} else if (current.kind === "any") {
			base = event++;
			action++;
		} else if (!("add" in current) || fits(current.kind, times.get(event), current.add(times.get(base)))) {
			back.push(action, event, base);
			base = event;
			action++;
		} else if (current.kind.startsWith("<")) {
			if (!goBack()) break;
		} else if (++event === end && !goBack()) break;
		if (i > MAX_ITERATIONS) {
			fail("TOO_SLOW", `Pattern application proves too difficult, exceeding max iterations (${MAX_ITERATIONS})`);
		}
	}
	// what is left may stand for no events at all
	while (action < actions.length) {
		const { kind, isZero } = actions[action] as { kind: string; isZero?: boolean };
		if (kind !== "many" && kind !== "<=" && kind !== "<" && !(kind === ">=" && isZero)) break;
		action++;
	}
	if (event === first) event++;
	return action === actions.length ? event : -event - 1;
}

function fits(kind: TimeKind, time: NumberValue, limit: NumberValue): boolean {
	switch (kind) {
		case "<=":
			return time <= limit;
		case "<":
			return time < limit;
		case ">=":
			return time >= limit;
		case ">":
			return time > limit;
		case "==":
			// biome-ignore lint/suspicious/noDoubleEquals: one of them can be a bigint and the other not
			return time == limit;
	}
}

interface SequenceState extends Events {
	/** All events that there were. This is not written, and so patterns with events are never found in states that were read. */
	seen: number;
}

/** `sequence_match(pattern)(time, event, …)` and `sequence_count` */
class SequenceFunction extends EventsFunction {
	readonly resultType: DataType;
	readonly #pattern: Pattern;

	constructor(name: string, argumentTypes: readonly DataType[], pattern: string) {
		super(name, argumentTypes, [pattern]);
		this.resultType = name === "sequence_count" ? types.uint64 : types.uint8;
		const bits = /^uint(128|256)$/.exec(argumentTypes[0]!.id);
		this.#pattern = parsePattern(pattern, argumentTypes.length - 1, bits ? Number(bits[1]) : 64);
	}

	/** States do not depend on the pattern. */
	override get stateKey(): string {
		return `${this.name}(${this.argumentTypes.map((type) => type.baseName).join(", ")})`;
	}

	override create(): SequenceState {
		return { ...super.create(), seen: 0 };
	}

	bind([time, ...conditions]: readonly Column[]): RowStep<Events> {
		const bits = eventBits(conditions);
		return (state, row) => {
			const events = bits[row]!;
			if (events === 0) return;
			state.times.push(time!.get(row) as NumberValue);
			state.marks.push(events);
			state.sorted = false;
			(state as SequenceState).seen |= events;
		};
	}

	merge(state: Events, other: Events): void {
		if (other.times.size === 0) return;
		state.times.pushAll(other.times);
		state.marks.pushAll(other.marks);
		state.sorted = false;
		(state as SequenceState).seen |= (other as SequenceState).seen;
	}

	result(state: Events, output: ColumnBuilder): void {
		const { actions, steps, hasTime, events } = this.#pattern;
		const isCount = this.name === "sequence_count";
		if ((events & ~(state as SequenceState).seen) !== 0) {
			output.append(isCount ? 0n : 0);
			return;
		}
		sortByTime(state);
		if (!isCount) {
			output.append((hasTime ? matchActions(actions, state, 0) >= 0 : matchSteps(steps, state)) ? 1 : 0);
			return;
		}
		let count = 0;
		for (let at = 0; at < state.times.size; count++) {
			at = matchActions(actions, state, at);
			if (at < 0) break;
		}
		output.append(BigInt(count));
	}

	protected writeMark(mark: number, output: ByteWriter): void {
		output.u32(mark);
		output.u32(0);
	}

	protected readMark(input: ByteReader): number {
		const mark = input.u32();
		input.u32();
		return mark;
	}
}

/** Events at the same time change places as in Proton. */
function sortByTime(state: Events): void {
	if (state.sorted) return;
	state.sorted = true;
	const { times } = state;
	const { size } = times;
	let at = 1;
	while (at < size && times.get(at - 1) < times.get(at)) at++;
	if (at >= size) return;
	const order = new Uint32Array(size).map((_, i) => i);
	unstableSort(order, 0, size, (a, b) => times.get(a) < times.get(b));
	reorder(state, order);
}

function sequenceFunction(call: Call): SequenceFunction {
	const { name, types: argumentTypes, parameters } = call;
	if (parameters.length !== 1) wrongCount(`Aggregate function ${name} requires exactly one parameter.`);
	if (argumentTypes.length < 3) fail("TOO_FEW_ARGUMENTS_FOR_FUNCTION", `Aggregate function ${name} requires at least 3 arguments.`);
	if (argumentTypes.length - 1 > MAX_EVENTS) {
		fail("TOO_MANY_ARGUMENTS_FOR_FUNCTION", `Aggregate function ${name} supports up to ${MAX_EVENTS} event arguments.`);
	}
	checkConditions(call);
	const pattern = getString(parameters[0]!);
	const [time] = argumentTypes as [DataType];
	if (!isTime(time)) illegalType(`Illegal type ${time.name} of first argument of aggregate function ${name}, must be datetime`);
	return new SequenceFunction(name, argumentTypes, pattern);
}

export function registerEventSequences(): void {
	defineAggregate("retention", (call) => {
		const { name, types: argumentTypes } = call;
		noParameters(call);
		if (argumentTypes.length < 2) wrongCount(`Not enough event arguments for aggregate function ${name}`);
		if (argumentTypes.length > MAX_EVENTS) wrongCount(`Too many event arguments for aggregate function ${name}`);
		argumentTypes.forEach((type, i) => {
			if (!isCondition(type)) illegalType(`Illegal type ${type.name} of argument ${i} of aggregate function ${name}, must be uint8`);
		});
		return new RetentionFunction(name, argumentTypes);
	});
	defineAggregate("window_funnel", (call) => {
		const { name, types: argumentTypes, parameters } = call;
		if (parameters.length === 0) {
			wrongCount(`Aggregate function ${name} requires at least one parameter: <window>, [option, [option, ...]]`);
		}
		if (argumentTypes.length < 2) {
			wrongCount(`Aggregate function ${name} requires one timestamp argument and at least one event condition.`);
		}
		if (argumentTypes.length > MAX_EVENTS + 1) wrongCount(`Too many event arguments for aggregate function ${name}`);
		checkConditions(call);
		const [time] = argumentTypes as [DataType];
		if (!isTime(time)) {
			illegalType(`Illegal type ${time.name} of first argument of aggregate function ${name}, must be unsigned number, date, datetime`);
		}
		return new WindowFunnelFunction(call);
	});
	defineAggregate("sequence_match", sequenceFunction);
	defineAggregate("sequence_count", sequenceFunction);
}
