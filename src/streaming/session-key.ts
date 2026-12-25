import { createGroups, type GroupedStates, restoreState } from "../aggregates/aggregate-function.ts";
import { type Column, type ColumnVector, concatColumns } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { SavingSteps } from "../processors/checkpoint.ts";
import { Chunk, type Watermark } from "../processors/chunk.ts";
import { streamingTable } from "../processors/hash-table/choose.ts";
import { KeyColumns } from "../processors/hash-table/key-table.ts";
import { type AggregationLayout, AggregationState } from "./aggregation-states.ts";
import type { Clock } from "./clock.ts";
import { ColdGroups } from "./cold/cold-groups.ts";
import { WaitingList } from "./cold/waiting-list.ts";
import type { GroupRows } from "./groups.ts";
import { orderOfKeys } from "./key-order.ts";
import type { SavedLayout } from "./saved-layout.ts";
import { loadColumn, saveColumn } from "./state-columns.ts";

/** The open session of a key. */
interface OpenSession {
	/** Times of its first and last event. */
	first: bigint;
	last: bigint;
	/** Its number among those that wait to be closed by the timeout, or -1. */
	waiting: number;
}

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
	/** The session of each key that has a group, if it is open. */
	#sessions: (OpenSession | undefined)[] = [];
	/** Knows which sessions are open and in memory, and keeps the others. */
	readonly #cold: ColdGroups;
	readonly #waiting = new WaitingList();

	constructor(layout: AggregationLayout, now: Clock) {
		super(layout);
		this.#now = now;
		this.#table = streamingTable(layout.groups.keyTypes.length > 0 ? layout.groups.keyTypes : [layout.input[0]!.type]);
		this.#states = layout.functions.map(createGroups);
		this.#cold = new ColdGroups(layout.groups.cold!, (contents, address) => {
			contents.position += 16;
			this.#waiting.move(contents.f64(), -1 - address);
		});
	}

	get isEmpty(): boolean {
		return this.#cold.recency.size === 0 && this.#cold.store.size === 0;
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
			const groups = this.#find(input.keys, chunk.rows);
			const missing = this.#cold.touch(groups, chunk.rows, this.#table.size);
			if (missing.length > 0) this.#fetch(input.keys, groups, missing);
			if (start === undefined && end === undefined) this.#addRows(chunk, input, groups, parts);
			else this.#addByConditions(chunk, input, groups, parts);
			this.#spill();
			this.#closeGaps(this.#cold.mostGaps);
		}
		// The version counts how often there was a look at the sessions, not only the results.
		const columns = parts.length === 0 ? [] : parts[0]!.map((_, i) => concatColumns(parts.map((part) => part[i]!)));
		const [result] = this.versioned([new Chunk(columns, columns[0]?.size ?? 0, chunk.context)]);
		return result!.rows > 0 ? result : undefined;
	}

	/** The groups of keys, which are made if they are new. */
	#find(keys: readonly Column[], rows: number): Uint32Array {
		const groups = new Uint32Array(rows);
		if (this.#table.insert(keys, rows, groups) > 0) {
			this.#keys.append(keys, this.#table.fresh.subarray(0, this.#table.added));
			for (const states of this.#states) states.ensure(this.#table.size);
		}
		return groups;
	}

	/** Brings the sessions of some rows back into memory, if they are open. */
	#fetch(keys: readonly Column[], groups: Uint32Array, rows: Uint32Array): void {
		const { store } = this.#cold;
		if (store.size === 0) return;
		const found = store.find(
			keys.map((column) => column.gather(rows)),
			rows.length,
			true,
		);
		for (let i = 0; i < found.size; i++) this.#read(groups[rows[found.wanted[i]!]!]!, found.contents(i));
	}

	/** Writes all that is known about a session. */
	#write(group: number, output: ByteWriter): boolean {
		const { first, last, waiting } = this.#sessions[group]!;
		output.u64(first);
		output.u64(last);
		output.f64(waiting);
		output.f64(this.#waiting.since(waiting));
		for (const [i, call] of this.layout.functions.entries()) call.serialize(this.#states[i]!.get(group), output);
		return false;
	}

	/** Opens a session with what {@link #write} wrote, when there were so many functions. Returns when it began to wait. */
	#read(group: number, input: ByteReader, functions = this.layout.functions.length): number {
		const session = this.#openSession(group);
		session.first = input.u64();
		session.last = input.u64();
		session.waiting = input.f64();
		this.#waiting.move(session.waiting, group);
		const since = input.f64();
		for (const [i, call] of this.layout.functions.slice(0, functions).entries()) {
			restoreState(this.#states[i]!, group, call.deserialize(input));
		}
		return since;
	}

	/** Moves the sessions out of memory that had no rows for the longest time, if there are too many. */
	#spill(): void {
		const cold = this.#cold;
		if (cold.excess > 0) this.#putAway(cold.excess);
	}

	#putAway(count: number): void {
		const cold = this.#cold;
		cold.putAway(
			cold.recency.takeOldest(count),
			(groups) => this.#keys.columns!.map((column) => column.gather(groups)),
			(group, output) => this.#write(group, output),
			(group, address) => {
				const { waiting } = this.#sessions[group]!;
				if (address === undefined) this.#waiting.remove(waiting);
				else this.#waiting.move(waiting, -1 - address);
				this.#sessions[group] = undefined;
			},
		);
	}

	#timesOf({ columns }: Chunk): ArrayLike<number | bigint> {
		return (columns[this.layout.params.sessionKey!.time]!.full() as ColumnVector).data;
	}

	#openSession(group: number): OpenSession {
		const session = { first: (1n << 64n) - 1n, last: 0n, waiting: -1 };
		for (const states of this.#states) states.reset(group);
		this.#sessions[group] = session;
		this.#cold.recency.touch(group);
		return session;
	}

	#close(group: number): void {
		this.#waiting.remove(this.#sessions[group]!.waiting);
		this.#sessions[group] = undefined;
		this.#cold.recency.remove(group);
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
			if (session && session.waiting < 0) session.waiting = this.#waiting.add(group, now);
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
			session.waiting = this.#waiting.add(group, now);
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
		const isClosed = (place: number): boolean => closed.has(place);
		const old = this.#waiting.takeOld(this.#now() - timeout, isClosed);
		if (closed.size > 0) this.#waiting.dropFirst(isClosed, (places) => this.#sortByKey(places));
		if (old.places.length === 0) return;
		const groups: number[] = [];
		const since: number[] = [];
		const addresses: number[] = [];
		for (const [i, place] of old.places.entries()) {
			if (place < 0) addresses.push(-1 - place);
			else {
				groups.push(place);
				since.push(old.since[i]!);
			}
		}
		if (addresses.length > 0) {
			const rows = this.#cold.store.takeAt(Float64Array.from(addresses));
			if (rows.size > 0) {
				const found = this.#find(rows.keys(this.layout.groups.keyTypes), rows.size);
				this.#cold.reserve(this.#table.size);
				for (const [i, group] of found.entries()) {
					groups.push(group);
					since.push(this.#read(group, rows.contents(i)));
				}
			}
		}
		if (groups.length > 0 && !onlyMaxSpan) parts.push(this.#resultsOf(this.#sortByAge(groups, since)));
		for (const group of groups) this.#close(group);
	}

	/** Places in the list of those that wait, in the order of the keys. Those of sessions that are not in memory come last. */
	#sortByKey(places: readonly number[]): number[] {
		const groups = Uint32Array.from(places.filter((place) => place >= 0));
		const keys = this.#keys.columns!.map((column) => column.gather(groups));
		const order = orderOfKeys(keys, this.layout.groups.keyTypes);
		return [...Array.from(order, (at) => groups[at]!), ...places.filter((place) => place < 0)];
	}

	/** Sessions that began in the same millisecond come in the order of their keys. */
	#sortByAge(sessions: readonly number[], since: readonly number[]): Uint32Array {
		const order = [...sessions.keys()].sort((a, b) => since[a]! - since[b]!);
		const groups = Uint32Array.from(order, (i) => sessions[i]!);
		for (let start = 0, end = 0; start < groups.length; start = end) {
			while (end < groups.length && since[order[end]!] === since[order[start]!]) end++;
			if (end - start === 1) continue;
			const run = groups.slice(start, end);
			const keys = this.#keys.columns!.map((column) => column.gather(run));
			for (const [i, at] of orderOfKeys(keys, this.layout.groups.keyTypes).entries()) groups[start + i] = run[at]!;
		}
		return groups;
	}

	/** Makes new tables without the keys that have no session in memory, if there are more than so many. */
	#closeGaps(most: number): void {
		const { size } = this.#table;
		const cold = this.#cold;
		const open = cold.recency.size;
		if (size - open <= Math.max(most, open)) return;
		const kept = Uint32Array.from({ length: size }, (_, group) => group).filter((group) => this.#sessions[group]);
		const old = this.#states;
		this.#fill(kept.length > 0 ? this.#keys.columns!.map((column) => column.gather(kept)) : [], kept.length);
		for (const [i, states] of this.#states.entries()) {
			for (const [number, group] of kept.entries()) restoreState(states, number, old[i]!.get(group));
		}
		this.#sessions = Array.from(kept, (group) => this.#sessions[group]);
		for (const [number, session] of this.#sessions.entries()) this.#waiting.move(session!.waiting, number);
		cold.renumber(kept);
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

	override close(): void {
		this.#cold.store.close();
	}

	/** Open sessions in parts, those in memory first: their keys, what is known about each, and when that was written. */
	protected *saveGroups(output: ByteWriter): SavingSteps {
		const cold = this.#cold;
		const { keyTypes } = this.layout.groups;
		cold.prepareToSave((groups) => this.#keys.columns!.map((column) => column.gather(groups)));
		output.varUInt(cold.recency.size + cold.store.size);
		output.f64(this.#waiting.first);
		const hot = cold.recency.inOrder().filter((group) => !cold.isOver(group));
		if (hot.length > 0) {
			output.varUInt(hot.length);
			for (const [i, type] of keyTypes.entries()) saveColumn(output, type, this.#keys.columns![i]!.gather(hot));
			for (const [at, group] of hot.entries()) {
				if (at % 1024 === 1023) yield;
				this.#write(group, output);
				output.u32(cold.written[group]!);
			}
		}
		for (const rows of cold.store.all()) {
			yield true;
			output.varUInt(rows.size);
			for (const [i, column] of rows.keys(keyTypes).entries()) saveColumn(output, keyTypes[i]!, column);
			for (let row = 0; row < rows.size; row++) {
				const contents = rows.contents(row);
				output.append(contents.take(contents.remaining));
				output.u32(rows.written[row]!);
			}
		}
		output.varUInt(0);
		cold.store.expiry.save(output);
	}

	/** Reads sessions as they were saved before they could leave the memory: all together, with their places in the list of those that wait. */
	#loadOld(input: ByteReader, saved: SavedLayout): void {
		const count = input.varUInt();
		if (count === 0) return;
		const groups = this.#find(
			this.layout.groups.keyTypes.map((type) => loadColumn(input, type, count)),
			count,
		);
		this.#cold.reserve(this.#table.size);
		for (const group of groups) {
			const session = this.#openSession(group);
			session.first = input.u64();
			session.last = input.u64();
			session.waiting = input.varUInt() - 1;
			const since = input.f64();
			if (session.waiting >= 0) this.#waiting.restore(session.waiting, group, since);
			for (let i = 0; i < saved.functions; i++) restoreState(this.#states[i]!, group, this.layout.functions[i]!.deserialize(input));
		}
	}

	protected loadGroups(input: ByteReader, saved: SavedLayout): void {
		if (!saved.hasCold) {
			this.#loadOld(input, saved);
			return;
		}
		const cold = this.#cold;
		const { keyTypes } = this.layout.groups;
		const isSmall = input.varUInt() <= cold.mostHot;
		this.#waiting.first = input.f64();
		for (;;) {
			input.turnOver();
			const count = input.varUInt();
			if (count === 0) break;
			const groups = this.#find(
				keyTypes.map((type) => loadColumn(input, type, count)),
				count,
			);
			cold.reserve(this.#table.size);
			for (const group of groups) {
				const since = this.#read(group, input, saved.functions);
				const { waiting } = this.#sessions[group]!;
				if (waiting >= this.#waiting.first) this.#waiting.restore(waiting, group, since);
				cold.written[group] = input.u32();
			}
			if (!isSmall) this.#putAway(count);
		}
		cold.store.expiry.load(input);
	}
}
