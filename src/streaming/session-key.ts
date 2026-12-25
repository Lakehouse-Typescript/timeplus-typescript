import { createGroups, type GroupedStates } from "../aggregates/aggregate-function.ts";
import { type Column, type ColumnVector, concatColumns } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { Chunk, type Watermark } from "../processors/chunk.ts";
import { streamingTable } from "../processors/hash-table/choose.ts";
import { KeyColumns } from "../processors/hash-table/key-table.ts";
import { type AggregationLayout, AggregationState } from "./aggregation-states.ts";
import type { Clock } from "./clock.ts";
import { type GroupRows, restoreState } from "./groups.ts";
import { orderOfKeys } from "./key-order.ts";
import type { SavedLayout } from "./saved-layout.ts";
import { loadColumn, saveColumn } from "./state-columns.ts";

/** A session that waits to be closed by the timeout. */
interface Waiting {
	readonly group: number;
	readonly since: number;
	isDone: boolean;
}

/** The open session of a key. */
interface OpenSession {
	/** Times of its first and last event. */
	first: bigint;
	last: bigint;
	waiting: Waiting | undefined;
}

/** Forgotten keys are removed when there are more than this and more than of the others. */
const MANY_FORGOTTEN = 1024;

/** The rows of a result: numbers of rows of the input that have the keys, and the values. */
class SessionResults {
	readonly rows: number[] = [];
	readonly #builders;

	constructor(layout: AggregationLayout, capacity: number) {
		this.#builders = layout.functions.map((call) => ({ call, output: call.resultType.builder(capacity) }));
	}

	add(row: number, group: number, states: readonly GroupedStates[]): void {
		this.rows.push(row);
		for (const [i, { call, output }] of this.#builders.entries()) call.result(states[i]!.get(group), output);
	}

	columns(keys: readonly Column[]): Column[] {
		const rows = Uint32Array.from(this.rows);
		return [...keys.map((key) => key.gather(rows)), ...this.#builders.map(({ output }) => output.finish())];
	}
}

/** `EMIT AFTER SESSION CLOSE`: each key has a session, which gives its result once and is forgotten then. */
export class SessionKeyState extends AggregationState {
	/** Milliseconds since 1970. */
	readonly #now: Clock;
	#table;
	#keys = new KeyColumns();
	#states: GroupedStates[];
	/** The session of each key that was seen, if it is open. */
	#sessions: (OpenSession | undefined)[] = [];
	#open = 0;
	/** Sessions by age, the oldest first. */
	#waiting: Waiting[] = [];

	constructor(layout: AggregationLayout, now: Clock) {
		super(layout);
		this.#now = now;
		this.#table = streamingTable(layout.groups.keyTypes.length > 0 ? layout.groups.keyTypes : [layout.input[0]!.type]);
		this.#states = layout.functions.map(createGroups);
	}

	get isEmpty(): boolean {
		return this.#open === 0;
	}

	add(): Watermark | undefined {
		throw new DbError("LOGICAL_ERROR", "Sessions give results when rows are added");
	}

	addEach(): Column[] {
		throw new DbError("LOGICAL_ERROR", "Sessions give results when they are closed");
	}

	/** Takes rows in, and gives the results of the sessions that they close and of those that are too old. */
	addAll(chunk: Chunk): Chunk | undefined {
		if (this.layout.groups.keyTypes.length === 0) {
			throw new DbError("NOT_IMPLEMENTED", "`EMIT AFTER SESSION CLOSE` only supports WithoutKey hash key.");
		}
		const { start, end } = this.layout.params.sessionKey!;
		const parts: Column[][] = [];
		if (chunk.rows === 0) this.#closeOld(new Set(), parts);
		else {
			const input = this.layout.rowsOf(chunk);
			const groups = new Uint32Array(chunk.rows);
			if (this.#table.insert(input.keys, chunk.rows, groups) > 0) {
				this.#keys.append(input.keys, this.#table.fresh.subarray(0, this.#table.added));
				for (const states of this.#states) states.ensure(this.#table.size);
			}
			if (start === undefined && end === undefined) this.#addRows(chunk, input, groups, parts);
			else this.#addByConditions(chunk, input, groups, parts);
			this.#forget();
		}
		// The version counts how often there was a look at the sessions, not only the results.
		const columns = parts.length === 0 ? [] : parts[0]!.map((_, i) => concatColumns(parts.map((part) => part[i]!)));
		const [result] = this.versioned([new Chunk(columns, columns[0]?.size ?? 0, chunk.context)]);
		return result!.rows > 0 ? result : undefined;
	}

	#timesOf({ columns }: Chunk): ArrayLike<number | bigint> {
		return (columns[this.layout.params.sessionKey!.time]!.full() as ColumnVector).data;
	}

	#openSession(group: number): OpenSession {
		const session = { first: (1n << 64n) - 1n, last: 0n, waiting: undefined };
		for (const states of this.#states) states.reset(group);
		this.#sessions[group] = session;
		this.#open++;
		return session;
	}

	#close(group: number): void {
		const { waiting } = this.#sessions[group]!;
		if (waiting) waiting.isDone = true;
		this.#sessions[group] = undefined;
		this.#open--;
	}

	#wait(group: number, session: OpenSession, since: number): void {
		session.waiting = { group, since, isDone: false };
		this.#waiting.push(session.waiting);
	}

	/** Notes the time of an event. Returns whether the session is as long as it may be. */
	#extend(session: OpenSession, event: number | bigint): boolean {
		const time = BigInt.asUintN(64, BigInt(event));
		if (time < session.first) session.first = time;
		if (time > session.last) session.last = time;
		return session.last - session.first >= this.layout.params.sessionKey!.maxSpan;
	}

	#resultsOf(groups: Uint32Array): Column[] {
		return [...this.#keys.columns!.map((column) => column.gather(groups)), ...this.#states.map((states) => states.results(groups))];
	}

	/** Every row belongs to the session of its key. */
	#addRows(chunk: Chunk, { args, rows, delta }: GroupRows, groups: Uint32Array, parts: Column[][]): void {
		const fresh: number[] = [];
		for (let row = 0; row < rows; row++) {
			const group = groups[row]!;
			if (this.#sessions[group]) continue;
			this.#openSession(group);
			fresh.push(group);
		}
		for (const [i, states] of this.#states.entries()) states.add(groups, args[i]!, 0, rows, delta);
		const times = this.#timesOf(chunk);
		const full: number[] = [];
		for (let row = 0; row < rows; row++) if (this.#extend(this.#sessions[groups[row]!]!, times[row]!)) full.push(groups[row]!);
		const closed = new Set(full);
		if (full.length > 0) parts.push(this.#resultsOf(Uint32Array.from(full)));
		for (const group of closed) this.#close(group);
		this.#closeOld(closed, parts);
		const now = this.#now();
		for (const group of fresh) {
			const session = this.#sessions[group];
			if (session && !session.waiting) this.#wait(group, session, now);
		}
	}

	/** Columns say which rows start and end sessions. */
	#addByConditions(chunk: Chunk, input: GroupRows, groups: Uint32Array, parts: Column[][]): void {
		const { start, end, onlyMaxSpan, mergeOpenSessions, includeEnd } = this.layout.params.sessionKey!;
		const { args, rows, delta } = input;
		const flags = (position: number | undefined) =>
			position === undefined ? undefined : ((chunk.columns[position]!.full() as ColumnVector).data as Uint8Array);
		const starts = flags(start);
		const ends = flags(end);
		const times = this.#timesOf(chunk);
		const results = new SessionResults(this.layout, rows);
		const closed = new Set<number>();
		const now = this.#now();

		const extend = (row: number, session: OpenSession): boolean => {
			for (const [i, states] of this.#states.entries()) states.add(groups, args[i]!, row, row + 1, delta);
			return this.#extend(session, times[row]!);
		};
		const close = (row: number, group: number, isGiven: boolean): void => {
			if (isGiven) results.add(row, group, this.#states);
			this.#close(group);
			closed.add(group);
		};
		const open = (row: number, group: number): void => {
			const session = this.#openSession(group);
			extend(row, session);
			this.#wait(group, session, now);
		};

		for (let row = 0; row < rows; row++) {
			const group = groups[row]!;
			const session = this.#sessions[group];
			if (ends && ends[row] !== 0) {
				if (session) {
					if (includeEnd) extend(row, session);
					close(row, group, !onlyMaxSpan || session.last - session.first >= this.layout.params.sessionKey!.maxSpan);
				} else if (includeEnd) {
					extend(row, this.#openSession(group));
					results.add(row, group, this.#states);
					this.#close(group);
				}
			} else if (!session) {
				if (starts?.[row] !== 0) open(row, group);
			} else if (starts && starts[row] !== 0 && !mergeOpenSessions) {
				close(row, group, !onlyMaxSpan);
				open(row, group);
			} else if (extend(row, session)) close(row, group, true);
		}
		if (results.rows.length > 0) parts.push(results.columns(input.keys));
		this.#closeOld(closed, parts);
	}

	/** Closes sessions that have been open for too long. A key in `closed` had one that was closed just now, and does not wait any more. */
	#closeOld(closed: ReadonlySet<number>, parts: Column[][]): void {
		const { timeout, onlyMaxSpan } = this.layout.params.sessionKey!;
		const now = this.#now();
		const old: Waiting[] = [];
		let count = 0;
		for (const waiting of this.#waiting) {
			if (!waiting.isDone && !closed.has(waiting.group)) {
				if (now <= waiting.since + timeout) break;
				old.push(waiting);
			}
			count++;
		}
		if (count > 0) this.#waiting = this.#waiting.slice(count);
		if (old.length > 0 && !onlyMaxSpan) parts.push(this.#resultsOf(this.#sortByAge(old)));
		for (const { group } of old) this.#close(group);
	}

	/** Sessions that began in the same millisecond come in the order of their keys. */
	#sortByAge(sessions: readonly Waiting[]): Uint32Array {
		const groups = Uint32Array.from(sessions, ({ group }) => group);
		for (let start = 0, end = 0; start < groups.length; start = end) {
			while (end < groups.length && sessions[end]!.since === sessions[start]!.since) end++;
			if (end - start === 1) continue;
			const run = groups.slice(start, end);
			const keys = this.#keys.columns!.map((column) => column.gather(run));
			for (const [i, at] of orderOfKeys(keys, this.layout.groups.keyTypes).entries()) groups[start + i] = run[at]!;
		}
		return groups;
	}

	/** Makes new tables without the keys that have no session. */
	#forget(): void {
		const size = this.#table.size;
		const forgotten = size - this.#open;
		if (forgotten <= MANY_FORGOTTEN || forgotten <= this.#open) return;
		const numbers = new Map<number, number>();
		const kept: number[] = [];
		for (let group = 0; group < size; group++) {
			if (!this.#sessions[group]) continue;
			numbers.set(group, kept.length);
			kept.push(group);
		}
		const old = this.#states;
		const keys = this.#keys.columns!.map((column) => column.gather(Uint32Array.from(kept)));
		this.#fill(keys, kept.length);
		for (const [i, states] of this.#states.entries()) for (const [group, number] of numbers) states.merge(number, old[i]!.get(group));
		this.#sessions = kept.map((group) => this.#sessions[group]);
		this.#waiting = this.#waiting.filter(({ isDone }) => !isDone).map((waiting) => ({ ...waiting, group: numbers.get(waiting.group)! }));
		for (const waiting of this.#waiting) this.#sessions[waiting.group]!.waiting = waiting;
	}

	#fill(keys: readonly Column[], count: number): void {
		const { keyTypes } = this.layout.groups;
		this.#table = streamingTable(keyTypes);
		this.#keys = new KeyColumns();
		this.#states = this.layout.functions.map(createGroups);
		if (count === 0) return;
		this.#table.insert(keys, count, new Uint32Array(count));
		this.#keys.append(keys, this.#table.fresh.subarray(0, count));
		for (const states of this.#states) states.ensure(count);
	}

	protected *saveGroups(output: ByteWriter): Generator<void> {
		const groups = [...this.#sessions.keys()].filter((group) => this.#sessions[group]);
		output.varUInt(groups.length);
		if (groups.length === 0) return;
		const picked = Uint32Array.from(groups);
		for (const [i, type] of this.layout.groups.keyTypes.entries()) saveColumn(output, type, this.#keys.columns![i]!.gather(picked));
		const waiting = new Map(this.#waiting.map((entry, i) => [entry, i + 1]));
		for (const [at, group] of groups.entries()) {
			if (at % 1024 === 1023) yield;
			const session = this.#sessions[group]!;
			output.u64(session.first);
			output.u64(session.last);
			output.varUInt((session.waiting && waiting.get(session.waiting)) ?? 0);
			output.f64(session.waiting?.since ?? 0);
			for (const [i, call] of this.layout.functions.entries()) call.serialize(this.#states[i]!.get(group), output);
		}
	}

	protected loadGroups(input: ByteReader, saved: SavedLayout): void {
		const count = input.varUInt();
		if (count === 0) return;
		this.#fill(
			this.layout.groups.keyTypes.map((type) => loadColumn(input, type, count)),
			count,
		);
		const order: { place: number; entry: Waiting }[] = [];
		for (let group = 0; group < count; group++) {
			const session: OpenSession = { first: input.u64(), last: input.u64(), waiting: undefined };
			const place = input.varUInt();
			const since = input.f64();
			if (place > 0) {
				session.waiting = { group, since, isDone: false };
				order.push({ place, entry: session.waiting });
			}
			this.#sessions[group] = session;
			for (let i = 0; i < saved.functions; i++) restoreState(this.#states[i]!, group, this.layout.functions[i]!, input);
		}
		this.#open = count;
		this.#waiting = order.sort((a, b) => a.place - b.place).map(({ entry }) => entry);
	}
}
