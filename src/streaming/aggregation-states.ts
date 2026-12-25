import type { AggregateFunction } from "../aggregates/aggregate-function.ts";
import { type Column, ColumnConst, ColumnVector, concatColumns } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { repeating } from "../functions/not-ready.ts";
import { positionsOf } from "../processors/aggregator.ts";
import { Chunk, TIMEOUT_WATERMARK, type Watermark } from "../processors/chunk.ts";
import { plainColumn } from "../processors/plain-column.ts";
import type { StreamingAggregationParams } from "./aggregation.ts";
import { onlyUpdates } from "./emit-params.ts";
import { type GroupLayout, type GroupRows, Groups } from "./groups.ts";
import { sessionEnd, sessionStart, windowStart } from "./names.ts";
import { Sessions } from "./sessions.ts";
import { pickRows, timeColumn, WindowGroups } from "./window-groups.ts";
import { type TimeRange, type WindowOfBuckets, type WindowRule, windowRule } from "./window-times.ts";

export const laterOf = (a: Watermark, b: Watermark): Watermark => (a > b ? a : b);

/** Knows where the keys and arguments are in the input, and what the output looks like. */
export class AggregationLayout {
	readonly params: StreamingAggregationParams;
	readonly groups: GroupLayout;
	readonly input: Header;
	readonly functions: readonly AggregateFunction[];
	readonly #window: readonly number[];
	readonly #keys: readonly number[];
	readonly #args: readonly (readonly number[])[];

	constructor(input: Header, params: StreamingAggregationParams) {
		const { keys, windowKeys, aggregates, maxBlockSize, tracking, grouping } = params;
		this.input = input;
		this.params = params;
		this.functions = aggregates.map((aggregate) => aggregate.function);
		const positions = positionsOf(input, keys);
		this.#window = positions.slice(0, windowKeys);
		this.#keys = positions.slice(windowKeys);
		this.#args = aggregates.map((aggregate) => positionsOf(input, aggregate.arguments));
		this.groups = {
			keyTypes: this.#keys.map((position) => input[position]!.type),
			windowTypes: this.#window.map((position) => input[position]!.type),
			functions: this.functions,
			tracking: grouping === "user defined" ? "updates" : tracking,
			maxBlockSize,
		};
	}

	/** The columns `window_start` and `window_end` as far as they are keys. The first one names the buckets. */
	windowOf({ columns }: Chunk): Column[] {
		return this.#window.map((position) => columns[position]!.full());
	}

	rowsOf({ columns, rows }: Chunk): GroupRows {
		const plain = new Map<number, Column>();
		const argument = (position: number): Column => {
			let column = plain.get(position);
			if (!column) plain.set(position, (column = plainColumn(columns[position]!)));
			return column;
		};
		const { delta } = this.params;
		return {
			keys: this.#keys.map((position) => columns[position]!.full()),
			args: this.#args.map((list) => list.map(argument)),
			rows,
			delta: delta === undefined ? undefined : ((columns[delta]!.full() as ColumnVector).data as Int8Array),
		};
	}

	/** The start and end of a window in the columns that are keys. */
	windowColumns({ start, end }: TimeRange, rows: number): Column[] {
		const { keys } = this.params;
		return this.groups.windowTypes.map((type, i) => new ColumnConst(timeColumn(type, keys[i] === windowStart ? start : end), rows));
	}

	checkSize(size: number): void {
		const { maxRowsToGroupBy } = this.params;
		if (maxRowsToGroupBy === 0 || size <= maxRowsToGroupBy) return;
		throw new DbError("TOO_MANY_ROWS", `Limit for rows to GROUP BY exceeded: has ${size} rows, maximum: ${maxRowsToGroupBy}`);
	}
}

/** The groups of a query, or of one of its parts that do not know of each other, and what was said about them. */
export abstract class AggregationState {
	readonly layout: AggregationLayout;
	/** Rows have come since the last result. */
	hasNewRows = false;
	/** Number of the next result, for `emit_version()`. */
	#version = 0n;

	constructor(layout: AggregationLayout) {
		this.layout = layout;
	}

	/** Takes the rows of a chunk in. Returns the watermark to go on with, which most kinds leave as it is. */
	abstract add(chunk: Chunk): Watermark | undefined;

	/** Takes rows in one by one, and gives the keys and results after each of them. */
	abstract addEach(chunk: Chunk): Column[];

	/** Nothing was added yet. */
	abstract get isEmpty(): boolean;

	/** Adds the version, which is the same for all chunks of a result. */
	protected versioned(chunks: Chunk[]): Chunk[] {
		if (!this.layout.params.emitVersion) return chunks;
		const version = ColumnVector.of("i64", [this.#version++]);
		return chunks.map((chunk) => chunk.with([...chunk.columns, new ColumnConst(version, chunk.rows)]));
	}

	/** Adds versions to rows that are a result each. */
	protected versionedEach(columns: readonly Column[], rows: number): Column[] {
		if (!this.layout.params.emitVersion) return [...columns];
		const versions = new BigInt64Array(rows);
		for (let row = 0; row < rows; row++) versions[row] = this.#version++;
		return [...columns, new ColumnVector("i64", versions)];
	}

	save(output: ByteWriter): void {
		output.u8(this.hasNewRows ? 1 : 0);
		output.u64(this.#version);
	}

	load(input: ByteReader): void {
		this.hasNewRows = input.u8() === 1;
		this.#version = input.u64();
	}
}

const deltaColumn = (delta: number, rows: number): Column => new ColumnConst(ColumnVector.of("i8", [delta]), rows);

/** Groups without windows, which live as long as the query. */
export class GlobalState extends AggregationState {
	/** Rows come from several inputs, which Proton groups apart and then puts together for each result. */
	readonly #isMerged: boolean;
	#groups: Groups;
	/** After the first result groups come in the order in which they changed. */
	#isInTurn = false;

	constructor(layout: AggregationLayout, isMerged: boolean) {
		super(layout);
		this.#isMerged = isMerged;
		this.#groups = new Groups(layout.groups);
	}

	get isEmpty(): boolean {
		return this.#groups.size === 0;
	}

	add(chunk: Chunk): Watermark | undefined {
		this.hasNewRows = true;
		this.#groups.add(this.layout.rowsOf(chunk));
		this.layout.checkSize(this.#groups.size);
		return chunk.context?.watermark;
	}

	addEach(chunk: Chunk): Column[] {
		return this.versionedEach(this.#groups.addEach(this.layout.rowsOf(chunk)), chunk.rows);
	}

	/** The rows of the next result. */
	results(): Chunk[] {
		this.hasNewRows = false;
		const { emitChangelog, emit } = this.layout.params;
		if (emitChangelog) return this.#changelog();
		if (!onlyUpdates(emit)) {
			const chunks = this.versioned([...this.#chunksOf(this.#groups.order())]);
			if (emit.delta) this.#groups = new Groups(this.layout.groups);
			return chunks;
		}
		const chunks = this.versioned([...this.#chunksOf(this.#changedGroups())]);
		this.#settle();
		return chunks;
	}

	#changedGroups(): Uint32Array {
		const groups = this.#groups;
		if (this.#isMerged) return groups.changedAmongThemselves();
		return this.#isInTurn ? groups.changedInTurn() : groups.changedInOrder();
	}

	#settle(): void {
		const { keys, onlyRealUpdates } = this.layout.params;
		this.#isInTurn = keys.length > 0 && onlyRealUpdates;
		this.#groups.settle();
	}

	/** First what the last result said about the changed groups, to be taken back, and then what is true now. */
	#changelog(): Chunk[] {
		const groups = this.#groups;
		const changed = this.#changedGroups();
		const hasKeys = this.layout.params.keys.length > 0;
		// Without keys the one group is there even if it has no rows.
		const isTakenBack = groups.hasPrevious && changed.length > 0;
		const before = hasKeys || this.#isMerged ? groups.filledBefore(changed) : isTakenBack ? changed : new Uint32Array(0);
		const now = hasKeys ? groups.filled(changed) : changed;
		const chunks: Chunk[] = [];
		for (const { columns, rows } of this.#chunksOf(before, true)) {
			chunks.push(new Chunk([...columns, deltaColumn(-1, rows)], rows, { consecutive: true, avoidWatermark: true }));
		}
		for (const { columns, rows } of this.#chunksOf(now)) chunks.push(new Chunk([...columns, deltaColumn(1, rows)], rows));
		if (chunks.length > 0) groups.keepPrevious();
		this.#settle();
		return chunks;
	}

	*#chunksOf(picked: Uint32Array, previous = false): Generator<Chunk> {
		for (const piece of this.#groups.pieces(picked)) yield new Chunk(this.#groups.columns(piece, previous), piece.length);
	}

	override save(output: ByteWriter): void {
		super.save(output);
		output.u8(this.#isInTurn ? 1 : 0);
		this.#groups.save(output);
	}

	override load(input: ByteReader): void {
		super.load(input);
		this.#isInTurn = input.u8() === 1;
		this.#groups.load(input);
	}
}

/** Groups that give results when the aggregate function of a user says so. */
export class OwnEmitState extends AggregationState {
	readonly #groups: Groups;
	/** The last chunk, until its results are there. */
	#added: Chunk | undefined;

	constructor(layout: AggregationLayout) {
		super(layout);
		this.#groups = new Groups(layout.groups);
	}

	get isEmpty(): boolean {
		return this.#groups.size === 0;
	}

	/** The chunk may come again if {@link results} had to wait. */
	add(chunk: Chunk): Watermark | undefined {
		if (chunk === this.#added) return undefined;
		this.#added = chunk;
		this.#groups.add(this.layout.rowsOf(chunk));
		this.layout.checkSize(this.#groups.size);
		return undefined;
	}

	addEach(chunk: Chunk): Column[] {
		return this.versionedEach(this.#groups.addEach(this.layout.rowsOf(chunk)), chunk.rows);
	}

	/** Results that functions have ready after the last rows; a group may have several, or none. */
	results(): Chunk | undefined {
		const [call] = this.layout.functions;
		const groups = this.#groups.changedInOrder();
		const { columns, rows } = repeating(() => this.#groups.columnsOfEach(groups, (state) => call!.flush!(state)));
		this.#groups.settle();
		this.#added = undefined;
		return rows > 0 ? new Chunk(this.versionedEach(columns, rows), rows) : undefined;
	}

	override save(output: ByteWriter): void {
		super.save(output);
		this.#groups.save(output);
	}

	override load(input: ByteReader): void {
		super.load(input);
		this.#groups.load(input);
	}
}

/** Groups by the windows of `tumble` and `hop`. */
export class WindowState extends AggregationState {
	protected readonly groups: WindowGroups;
	readonly #rule: WindowRule | undefined;
	readonly #onlyUpdates: boolean;

	constructor(layout: AggregationLayout) {
		super(layout);
		const { emit, grouping } = layout.params;
		this.groups = new WindowGroups(layout.groups);
		this.#rule = emit.window!.kind === "session" ? undefined : windowRule(emit.window!, grouping === "window start");
		this.#onlyUpdates = onlyUpdates(emit);
	}

	get isEmpty(): boolean {
		return this.groups.buckets.length === 0;
	}

	add(chunk: Chunk): Watermark | undefined {
		this.hasNewRows = true;
		this.groups.add(this.layout.windowOf(chunk), this.layout.rowsOf(chunk));
		this.checkSize();
		return chunk.context?.watermark;
	}

	protected checkSize(): void {
		if (this.layout.params.maxRowsToGroupBy > 0) this.layout.checkSize(this.groups.size);
	}

	addEach(chunk: Chunk): Column[] {
		const { rows } = chunk;
		const window = this.layout.windowOf(chunk);
		const all = this.layout.rowsOf(chunk);
		const [times] = window;
		const parts: Column[][] = [];
		for (let start = 0, row = 1; row <= rows; row++) {
			if (row < rows && times!.get(row) === times!.get(start)) continue;
			const picked = Uint32Array.from({ length: row - start }, (_, i) => start + i);
			const values = window.map((column) => column.slice(start, row));
			const first = Uint32Array.of(0);
			const name = BigInt(times!.get(start) as number | bigint);
			const own = this.groups.addEachToBucket(name, () => values.map((column) => column.gather(first)), pickRows(all, picked));
			parts.push([...values, ...own]);
			start = row;
		}
		return this.versionedEach(
			parts[0]!.map((_, i) => concatColumns(parts.map((part) => part[i]!))),
			rows,
		);
	}

	/** All windows that have rows, oldest first. */
	windows(): WindowOfBuckets[] {
		return this.#rule!.windows(this.groups.buckets);
	}

	/** The last window that has ended at a watermark. */
	lastClosed(watermark: Watermark): TimeRange | undefined {
		return this.#rule!.lastClosed(watermark);
	}

	/** The results of windows, one chunk for each that has any. */
	results(windows: readonly WindowOfBuckets[]): Chunk[] {
		this.hasNewRows = false;
		const isTumble = this.layout.params.emit.window!.kind === "tumble";
		const chunks: Chunk[] = [];
		for (const window of windows) {
			const found = this.groups.columns(window, this.#onlyUpdates);
			if (!found) continue;
			const { columns, rows } = found;
			const count = this.layout.groups.windowTypes.length;
			const all = isTumble ? columns : [...this.layout.windowColumns(window, rows), ...columns.slice(count)];
			chunks.push(...this.versioned([new Chunk(all, rows)]));
		}
		return chunks;
	}

	settle(windows: readonly WindowOfBuckets[]): void {
		if (this.#onlyUpdates) this.groups.settle(windows);
	}

	/** Forgets what no window needs any more after all that ended by the watermark were given. */
	removeExpired(watermark: Watermark): void {
		this.groups.removeUpTo(watermark === TIMEOUT_WATERMARK ? watermark : this.#rule!.lastExpired(watermark));
	}

	override save(output: ByteWriter): void {
		super.save(output);
		this.groups.save(output);
	}

	override load(input: ByteReader): void {
		super.load(input);
		this.groups.load(input);
	}
}

/** Groups by the sessions of `session(…)`. */
export class SessionState extends WindowState {
	readonly #sessions: Sessions;
	readonly #time: number;
	readonly #starts: number;
	readonly #ends: number;

	constructor(layout: AggregationLayout) {
		super(layout);
		const { emit } = layout.params;
		if (emit.mode === "per event") throw new DbError("UNSUPPORTED", "Session window aggregating is not supported for `EMIT PER EVENT`");
		const window = emit.window!;
		if (window.kind !== "session") throw new DbError("LOGICAL_ERROR", "The window is not a session");
		this.#sessions = new Sessions(window);
		[this.#time, this.#starts, this.#ends] = positionsOf(layout.input, [window.timeColumn, sessionStart, sessionEnd]) as [
			number,
			number,
			number,
		];
	}

	override add(chunk: Chunk): Watermark | undefined {
		this.hasNewRows = true;
		const { columns, rows } = chunk;
		const [times, starts, ends] = [this.#time, this.#starts, this.#ends].map((position) => columns[position]!.full() as ColumnVector);
		const pieces = this.#sessions.assign({ times: times!, starts: starts!, ends: ends! });
		const watermark = chunk.context?.watermark;
		if (pieces.length === 0) return watermark;
		const all = this.layout.rowsOf(chunk);
		for (const { id, rows: picked } of pieces) {
			// Until the window is known, its number stands for its times.
			const window = () => this.layout.groups.windowTypes.map((type) => timeColumn(type, id));
			this.groups.addToBucket(id, window, picked.length === rows ? all : pickRows(all, picked));
		}
		this.checkSize();
		if (watermark === TIMEOUT_WATERMARK) this.#sessions.endLast();
		const { lastEnd } = this.#sessions;
		if (lastEnd !== undefined) return lastEnd;
		if (this.layout.params.emit.mode === "after window close" || watermark === undefined) return undefined;
		return laterOf(watermark, this.#sessions.firstStart);
	}

	override windows(): WindowOfBuckets[] {
		return this.#sessions.windows();
	}

	/** Sessions are forgotten when they have ended, so that there are none to leave out. */
	override lastClosed(): undefined {
		return undefined;
	}

	override removeExpired(watermark: Watermark): void {
		this.groups.removeUpTo(this.#sessions.removeExpired(watermark));
	}

	override save(output: ByteWriter): void {
		super.save(output);
		this.#sessions.save(output);
	}

	override load(input: ByteReader): void {
		super.load(input);
		this.#sessions.load(input);
	}
}
