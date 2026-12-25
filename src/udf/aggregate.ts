import type { AggregateFunction, GroupedStates } from "../aggregates/aggregate-function.ts";
import { BoundAggregate, BoundStates, type RowStep } from "../aggregates/support.ts";
import { type Column, type ColumnBuilder, ColumnString, ColumnVector, type Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { FunctionContext } from "../functions/function.ts";
import { canRepeat, NotReady } from "../functions/not-ready.ts";
import { type DataType, parseType, types } from "../types/index.ts";
import type { CodeRunner, UserCode } from "./code.ts";
import type { Answer, AnyRequest, AnyResponse, AnyWire } from "./code-host.ts";
import type { CodeFunction } from "./definition.ts";
import type { Wire } from "./wire.ts";

/** The type of the last argument, which tells whether a row is new or taken back. */
const DELTA = types.int8;
/** Most states that are asked for their text at once. */
const MOST_AT_ONCE = 4096;

/** The state of one group. It lives where the code runs; here is only its number. */
class CodeState {
	readonly states: CodeStates;
	readonly id: number;
	/** Results that a function with its own emit has ready. */
	ready = 0;
	/** What `serialize` has given, if it was asked ahead of time. */
	saved: string | undefined;
	/** It was given away as a result, and must not change any more. */
	isGiven = false;
	/** The groups that it belongs to, and its place there. */
	owner: CodeGroups | undefined;
	place = 0;

	constructor(states: CodeStates, id: number) {
		this.states = states;
		this.id = id;
	}
}

type Change = "create" | "merge" | "mergeSaved" | "deserialize";

const numbers = (list: readonly CodeState[]): Uint32Array => Uint32Array.from(list, ({ id }) => id);

interface Changes {
	readonly kind: Change;
	readonly states: CodeState[];
	readonly from: CodeState[];
	readonly saved: string[];
	/** Where the states come from that are taken, if that is another program. */
	readonly giver: CodeStates | undefined;
}

/** What was sent, and what is to be done with the answer. */
interface Sent {
	readonly answer: Answer;
	readonly take?: (response: AnyResponse) => void;
}

interface Asked {
	readonly request: Extract<AnyRequest, { do: "finalize" | "serialize" }>;
	data: AnyWire | undefined;
}

/** The states of one aggregate function in a query. Changes are only sent off, and results are waited for. */
class CodeStates {
	readonly #open: () => CodeRunner;
	readonly #settle: FunctionContext["settle"];
	#runner: CodeRunner | undefined;
	#size = 0;
	/** Numbers that can be used again. */
	readonly #free: number[] = [];
	#dropped: number[] = [];
	readonly #unused = new FinalizationRegistry<number>((id) => this.#dropped.push(id));
	/** Changes of one kind that were not sent yet. */
	#changes: Changes | undefined;
	/** Others that are about to take states from here. */
	#takers = new Set<CodeStates>();
	/** What nobody has looked at yet. */
	readonly #unread: Sent[] = [];
	/** What was asked for since the last change, if those who asked may do so again. */
	readonly #asked: Asked[] = [];

	constructor(open: () => CodeRunner, settle: FunctionContext["settle"]) {
		this.#open = open;
		this.#settle = settle;
	}

	#new(): CodeState {
		const id = this.#free.pop() ?? this.#size++;
		const state = new CodeState(this, id);
		this.#unused.register(state, id);
		return state;
	}

	create(): CodeState {
		const state = this.#new();
		this.#change("create", state);
		return state;
	}

	#change(kind: Change, state: CodeState, from?: CodeState, saved?: string): void {
		const giver = from?.states === this ? undefined : from?.states;
		if (this.#changes?.kind !== kind || this.#changes.giver !== giver) this.#sendChanges();
		this.#changes ??= { kind, states: [], from: [], saved: [], giver };
		const { states, from: froms, saved: texts } = this.#changes;
		states.push(state);
		if (from) froms.push(from);
		if (saved !== undefined) texts.push(saved);
	}

	#sendChanges(): void {
		const changes = this.#changes;
		if (!changes) return;
		this.#changes = undefined;
		const { kind, from, saved, giver } = changes;
		const states = numbers(changes.states);
		if (kind === "create") this.#send({ do: kind, states });
		else if (kind === "merge") this.#send({ do: kind, states, from: numbers(from), program: giver && giver.#place!.program });
		else this.#send({ do: kind, states, data: textsOf(saved) });
	}

	get #place(): CodeRunner["place"] {
		this.#runner ??= this.#open();
		return this.#runner.place;
	}

	#send(request: AnyRequest, take?: (response: AnyResponse) => void): void {
		const takers = this.#takers;
		if (takers.size > 0) this.#takers = new Set();
		for (const taker of takers) taker.#sendChanges();
		this.#runner ??= this.#open();
		if (request.do !== "finalize" && request.do !== "serialize") this.#asked.length = 0;
		const answer = this.#runner.send(request);
		this.#unread.push(take ? { answer, take } : { answer });
		const { arrival } = answer;
		if (arrival) this.#settle?.(arrival);
		else this.read();
	}

	/** Looks at the answers to all that was sent; throws the first error. */
	read(waits = true): void {
		while (this.#unread.length > 0) {
			const { answer, take } = this.#unread[0]!;
			if (!waits && answer.arrival) return;
			// An answer with an error stays where it is, so that nobody goes on after it.
			const response = this.#runner!.read(answer, canRepeat());
			this.#unread.shift();
			take?.(response);
		}
	}

	/** The same, but does not wait. Throws `NotReady` if there are answers that have not come yet. */
	checkRead(): void {
		this.read(false);
		const last = this.#unread.at(-1)?.answer;
		if (last?.arrival) throw new NotReady("What a function has collected", last.arrival);
	}

	#dropUnused(): void {
		if (this.#dropped.length === 0) return;
		const dropped = this.#dropped;
		this.#dropped = [];
		this.#send({ do: "drop", states: Uint32Array.from(dropped) });
		this.#free.push(...dropped);
	}

	/** Gives rows to states. Those of state `i` end at `ends[i]`. */
	process(states: readonly CodeState[], ends: Uint32Array, args: readonly AnyWire[], isGrouped: boolean): void {
		this.read(false);
		this.#sendChanges();
		this.#dropUnused();
		for (const state of states) state.saved = undefined;
		this.#send({ do: "process", states: numbers(states), ends, args, isGrouped }, ({ counts }) => {
			if (counts) for (const [i, state] of states.entries()) state.ready = counts[i]!;
		});
	}

	/** Asks for something, and waits. The code is asked only once if whoever wants it has to come again. */
	#ask(request: Asked["request"]): AnyWire {
		const { states } = request;
		const isSame = ({ request: other }: Asked): boolean =>
			other.do === request.do && other.states.length === states.length && other.states.every((id, i) => id === states[i]);
		let asked = canRepeat() ? this.#asked.find(isSame) : undefined;
		if (!asked) {
			const fresh: Asked = { request, data: undefined };
			asked = fresh;
			this.#sendChanges();
			this.#send(request, ({ data }) => {
				fresh.data = data;
			});
			if (canRepeat()) this.#asked.push(fresh);
		}
		this.read();
		return asked.data!;
	}

	finalize(states: readonly CodeState[]): AnyWire {
		const data = this.#ask({ do: "finalize", states: numbers(states) });
		for (const state of states) state.ready = 0;
		return data;
	}

	/** The text of a state. As the next groups are likely to be asked for theirs too, all of them are. */
	save(state: CodeState, isForMerge = false): string {
		if (state.saved === undefined) {
			const { owner, place } = state;
			const others = owner && !isForMerge ? owner.from(place, MOST_AT_ONCE) : [state];
			const data = this.#ask({ do: "serialize", states: numbers(others), isForMerge });
			const { offsets, chars } = data as Extract<Wire, { kind: "text" }>;
			const texts = new ColumnString(offsets, chars);
			for (const [i, other] of others.entries()) other.saved = texts.get(i);
		}
		const saved = state.saved!;
		state.saved = undefined;
		return saved;
	}

	load(saved: string): CodeState {
		const state = this.#new();
		this.#change("deserialize", state, undefined, saved);
		return state;
	}

	merge(state: CodeState, other: CodeState): void {
		state.saved = undefined;
		if (other.states === this) this.#change("merge", state, other);
		else if (this.#place && other.states.#place?.host === this.#place.host) {
			other.states.#sendChanges();
			other.states.#takers.add(this);
			this.#change("merge", state, other);
		} else this.#change("mergeSaved", state, undefined, other.states.save(other, true));
	}
}

function textsOf(strings: readonly string[]): AnyWire {
	const { offsets, chars } = types.string.columnOf(strings) as ColumnString;
	return { kind: "text", offsets, chars };
}

/** An aggregate function in the language of a user. */
class CodeAggregate extends BoundAggregate<CodeState> {
	readonly resultType: DataType;
	readonly isUserDefined = true;
	readonly ownEmit: boolean;
	readonly #states: CodeStates;
	readonly #types: readonly DataType[];
	readonly #runner: () => CodeRunner;
	#ready: CodeRunner | undefined;
	/** The code wants to know which rows are taken back. */
	readonly #isChangelog: boolean;

	constructor(
		definition: CodeFunction,
		argumentTypes: readonly DataType[],
		parameters: readonly Value[],
		isChangelog: boolean,
		code: UserCode,
		context: FunctionContext,
	) {
		super(definition.name, argumentTypes, parameters);
		this.resultType = parseType(definition.returnType);
		this.ownEmit = definition.ownEmit ?? false;
		this.#types = definition.arguments.slice(0, -1).map(({ type }) => parseType(type));
		this.#isChangelog = isChangelog;
		this.#runner = () => {
			this.#ready ??= code.run(definition, this.resultType, context);
			return this.#ready;
		};
		this.#states = new CodeStates(this.#runner, context.settle);
	}

	create(): CodeState {
		return this.#states.create();
	}

	/** Inside of other functions rows are collected, but the code never gets to see them. */
	bind(): RowStep<CodeState> {
		return () => {};
	}

	override bindNegate(): RowStep<CodeState> {
		return () => {};
	}

	merge(state: CodeState, other: CodeState): void {
		this.#states.merge(state, other);
	}

	#finalize(states: readonly CodeState[]): Column {
		return this.#runner().toColumn(this.#states.finalize(states));
	}

	result(state: CodeState, output: ColumnBuilder): void {
		const results = this.#finalize([state]);
		output.appendRange(results, 0, results.size);
	}

	results(states: readonly CodeState[]): Column {
		return this.#finalize(states);
	}

	resultsOfCopies(states: readonly CodeState[]): Column {
		return this.#finalize(states.map((state) => this.clone(state)));
	}

	flush(state: CodeState): number {
		this.#states.checkRead();
		return state.ready;
	}

	serialize(state: CodeState, output: ByteWriter): void {
		output.string(this.#states.save(state));
	}

	deserialize(input: ByteReader): CodeState {
		return this.#states.load(input.string());
	}

	override clone(state: CodeState): CodeState {
		const copy = this.create();
		this.merge(copy, state);
		copy.ready = state.ready;
		return copy;
	}

	giveAway(state: CodeState): CodeState {
		state.isGiven = true;
		return state;
	}

	/** Gives rows to the code. `delta` has a number for each of them. */
	process(
		states: readonly CodeState[],
		ends: Uint32Array,
		args: readonly Column[],
		delta: Int8Array | undefined,
		isGrouped: boolean,
	): void {
		const runner = this.#runner();
		const wires = this.#types.map((type, i) => runner.toWire(args[i]!, type));
		if (this.#isChangelog) {
			const rows = ends[ends.length - 1]!;
			const signs = delta?.map((sign) => (sign >= 0 ? 1 : -1)) ?? new Int8Array(rows).fill(1);
			wires.push(runner.toWire(new ColumnVector("i8", signs), DELTA));
		}
		this.#states.process(states, ends, wires, isGrouped);
	}

	override createGroups(): GroupedStates<CodeState> {
		return new CodeGroups(this);
	}

	override createNestedGroups(): GroupedStates<CodeState> {
		return new UnfedGroups(this);
	}
}

/** States inside of other functions. */
class UnfedGroups extends BoundStates<CodeState> {
	override results(groups: Uint32Array): Column {
		return resultsOf(this.aggregate as CodeAggregate, this.states, groups);
	}
}

function resultsOf(aggregate: CodeAggregate, states: readonly CodeState[], groups: Uint32Array): Column {
	if (groups.length === 0) return aggregate.resultType.createColumn();
	return aggregate.results(Array.from(groups, (group) => states[group]!));
}

/** Gives all rows of a block to the code at once, those of each group together. */
class CodeGroups implements GroupedStates<CodeState> {
	readonly #function: CodeAggregate;
	readonly #states: CodeState[] = [];
	/** For each group its place among those of the block, counted from 1. */
	#places = new Uint32Array(0);

	constructor(aggregate: CodeAggregate) {
		this.#function = aggregate;
	}

	#put(group: number, state: CodeState): CodeState {
		state.owner = this;
		state.place = group;
		this.#states[group] = state;
		return state;
	}

	ensure(count: number): void {
		while (this.#states.length < count) this.#put(this.#states.length, this.#function.create());
	}

	/** States from a place on that were not saved yet. */
	from(place: number, most: number): CodeState[] {
		return this.#states.slice(place, place + most).filter(({ saved }) => saved === undefined);
	}

	/** The state of a group that is about to change. */
	#own(group: number): CodeState {
		const state = this.#states[group]!;
		return state.isGiven ? this.#put(group, this.#function.clone(state)) : state;
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (start >= end) return;
		if (this.#places.length < this.#states.length) this.#places = new Uint32Array(this.#states.length * 2);
		const places = this.#places;
		const found: number[] = [];
		const counts: number[] = [];
		for (let row = start; row < end; row++) {
			const group = groups[row]!;
			if (places[group] === 0) {
				places[group] = found.push(group);
				counts.push(0);
			}
			counts[places[group]! - 1]!++;
		}
		const ends = Uint32Array.from(counts);
		for (let i = 1; i < ends.length; i++) ends[i]! += ends[i - 1]!;
		const next = new Uint32Array(ends.length);
		next.set(ends.subarray(0, -1), 1);
		const rows = new Uint32Array(end - start);
		for (let row = start; row < end; row++) rows[next[places[groups[row]!]! - 1]!++] = row;
		for (const group of found) places[group] = 0;
		this.#function.process(
			found.map((group) => this.#own(group)),
			ends,
			args.map((column) => column.gather(rows)),
			delta && Int8Array.from(rows, (row) => delta[row]!),
			true,
		);
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (start >= end) return;
		this.#function.process(
			[this.#own(group)],
			Uint32Array.of(end - start),
			args.map((column) => (start === 0 && end === column.size ? column : column.slice(start, end))),
			delta?.subarray(start, end),
			false,
		);
	}

	results(groups: Uint32Array): Column {
		return resultsOf(this.#function, this.#states, groups);
	}

	get(group: number): CodeState {
		return this.#states[group]!;
	}

	merge(group: number, state: CodeState): void {
		this.#function.merge(this.#own(group), state);
	}

	restore(group: number, state: CodeState): void {
		this.#put(group, state);
	}

	reset(group: number): void {
		this.#put(group, this.#function.create());
	}
}

export interface AggregateCall {
	readonly argumentTypes: readonly DataType[];
	readonly parameters: readonly Value[];
	/** The rows come with a change of 1 or -1. */
	readonly isChangelog: boolean;
}

/** The function of a user for some arguments. Undefined if there cannot be one. */
export function userAggregate(
	definition: CodeFunction,
	{ argumentTypes, parameters, isChangelog }: AggregateCall,
	code: UserCode,
	context: FunctionContext,
): AggregateFunction | undefined {
	const { name, arguments: declared, language } = definition;
	const count = argumentTypes.at(-1)?.name === "int8" ? declared.length : declared.length - 1;
	if (argumentTypes.length !== count) {
		const message = `expect ${declared.length} arguments but get ${argumentTypes.length} for UDF ${name}`;
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", message);
	}
	for (const [i, given] of argumentTypes.entries()) {
		const type = parseType(declared[i]!.type);
		if (given.id === type.id) continue;
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `argument ${i} of UDF ${name}: expect type '${type.name}' but get '${given.name}'`);
	}
	if (language === "python" && definition.usesNumpy) {
		throw new DbError("UNSUPPORTED", "Numpy is not enabled, because Proton is not compiled with numpy library.");
	}
	if (language === "javascript" && context.settings.number("javascript_max_memory_bytes") === 0) return undefined;
	return new CodeAggregate(definition, argumentTypes, parameters, isChangelog, code, context) as AggregateFunction;
}
