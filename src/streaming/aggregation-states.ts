import type { AggregateFunction } from "../aggregates/aggregate-function.ts";
import { type Column, ColumnConst, ColumnVector, concatColumns } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { repeating } from "../functions/not-ready.ts";
import { positionsOf } from "../processors/aggregator.ts";
import type { SavingSteps } from "../processors/checkpoint.ts";
import { Chunk, TIMEOUT_WATERMARK, type Watermark } from "../processors/chunk.ts";
import { plainColumn } from "../processors/plain-column.ts";
import type { StreamingAggregationParams } from "./aggregation.ts";
import type { ColdRules } from "./cold/cold-store.ts";
import { onlyUpdates } from "./emit-params.ts";
import { type GroupLayout, type GroupRows, Groups } from "./groups.ts";
import { checkHybridKeys, hybridKeys } from "./hybrid-limits.ts";
import {
	changedTogether,
	joinAll,
	joinChanged,
	joinInputs,
	joinOwnChanges,
	joinPiecesApart,
	joinPrevious,
	joinUntilChanged,
	keepsPiecesApart,
} from "./joined-groups.ts";
import { sessionEnd, sessionStart, windowStart } from "./names.ts";
import { loadLayout, type SavedLayout, saveLayout } from "./saved-layout.ts";
import { Sessions } from "./sessions.ts";
import { type Bucket, pickRows, timeColumn, WindowGroups } from "./window-groups.ts";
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
	/** The types of keys were found to be good, for which Proton waits until there are rows. */
	#isChecked = false;

	/** With `cold` groups that are not used for a while leave the memory. */
	constructor(input: Header, params: StreamingAggregationParams, cold?: ColdRules) {
		const { keys, windowKeys, aggregates, maxBlockSize, tracking, grouping, hybrid, delta } = params;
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
			counts: tracking === "retractions" || (hybrid && delta !== undefined && keys.length > 0),
			maxBlockSize,
			cold,
		};
	}

	/** The columns `window_start` and `window_end` as far as they are keys. The first one names the buckets. */
	windowOf({ columns }: Chunk): Column[] {
		return this.#window.map((position) => columns[position]!.full());
	}

	rowsOf({ columns, rows }: Chunk): GroupRows {
		const { delta, hybrid } = this.params;
		if (hybrid && !this.#isChecked) {
			checkHybridKeys(this.groups);
			this.#isChecked = true;
		}
		const plain = new Map<number, Column>();
		const argument = (position: number): Column => {
			let column = plain.get(position);
			if (!column) plain.set(position, (column = plainColumn(columns[position]!)));
			return column;
		};
		const keys = this.#keys.map((position) => columns[position]!.full());
		return {
			keys: hybrid ? hybridKeys(this.groups, keys) : keys,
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

	/** Takes the rows of a chunk of an input in. Returns the watermark to go on with, which most kinds leave as it is. */
	abstract add(chunk: Chunk, input?: number): Watermark | undefined;

	/** Takes rows in one by one, and gives the keys and results after each of them. */
	abstract addEach(chunk: Chunk): Column[];

	/** Nothing was added yet. */
	abstract get isEmpty(): boolean;

	/** Lets go of files. */
	close(): void {}

	/** Adds the version, which is the same for all chunks of a result. */
	protected versioned(chunks: Chunk[]): Chunk[] {
		if (!this.layout.params.emitVersion) return chunks;
		const version = ColumnVector.of("i64", [this.#version++]);
		return chunks.map((chunk) => chunk.with([...chunk.columns, new ColumnConst(version, chunk.rows)]));
	}

	protected skipVersion(): void {
		this.#version++;
	}

	/** Adds versions to rows that are a result each. */
	protected versionedEach(columns: readonly Column[], rows: number): Column[] {
		if (!this.layout.params.emitVersion) return [...columns];
		const versions = new BigInt64Array(rows);
		for (let row = 0; row < rows; row++) versions[row] = this.#version++;
		return [...columns, new ColumnVector("i64", versions)];
	}

	/** Yields now and then, so that others have a turn. */
	*save(output: ByteWriter): SavingSteps {
		const { groups, params } = this.layout;
		output.u8(this.hasNewRows ? 1 : 0);
		output.u64(this.#version);
		output.u8(this.isEmpty ? 0 : 1);
		if (this.isEmpty) return;
		saveLayout(output, groups, params.hybrid);
		yield* this.saveGroups(output);
	}

	load(input: ByteReader): void {
		const { groups, params } = this.layout;
		this.hasNewRows = input.u8() === 1;
		this.#version = input.u64();
		// Without groups any other query can go on.
		if (input.u8() === 1) this.loadGroups(input, loadLayout(input, groups, params.hybrid));
	}

	protected abstract saveGroups(output: ByteWriter): SavingSteps;

	/** Fills a new state with what {@link saveGroups} has written. */
	protected abstract loadGroups(input: ByteReader, saved: SavedLayout): void;
}

/** Groups for a result, and which of them it has. */
interface PickedGroups {
	readonly groups: Groups;
	readonly picked: Uint32Array;
}

const allOf = (groups: Groups): PickedGroups => ({ groups, picked: groups.order() });

const filledOf = (groups: Groups): PickedGroups => ({ groups, picked: groups.filled(groups.order()) });

/** All groups of a table that was made for this result. */
function* allOfResult(result: Groups, pick: (groups: Groups) => PickedGroups): Generator<PickedGroups> {
	try {
		for (const view of result.views()) yield pick(view);
	} finally {
		result.close();
	}
}

/** Results of some groups, or those that they had before they changed. */
function* chunksOf(groups: Groups, picked: Uint32Array, previous = false): Generator<Chunk> {
	for (const piece of groups.pieces(picked)) yield new Chunk(groups.columns(piece, previous), piece.length);
}

const deltaColumn = (delta: number, rows: number): Column => new ColumnConst(ColumnVector.of("i8", [delta]), rows);

/** Groups without windows, which live as long as the query. */
export class GlobalState extends AggregationState {
	/** One for each input: Proton groups them apart and puts them together for each result. */
	#parts: Groups[];
	/** After the first result groups come in the order in which they changed. */
	#isInTurn = false;

	constructor(layout: AggregationLayout, inputs: number) {
		super(layout);
		const { hybrid, keys } = layout.params;
		const groups = inputs === 1 && hybrid && keys.length === 0 ? { ...layout.groups, copiesEmpty: true } : layout.groups;
		this.#parts = Array.from({ length: inputs }, () => new Groups(groups));
	}

	get isEmpty(): boolean {
		return this.#parts.every((part) => part.size === 0);
	}

	add(chunk: Chunk, input = 0): Watermark | undefined {
		this.hasNewRows = true;
		const part = this.#parts[input]!;
		part.add(this.layout.rowsOf(chunk));
		part.spill();
		this.layout.checkSize(part.size);
		return chunk.context?.watermark;
	}

	addEach(chunk: Chunk): Column[] {
		const [part] = this.#parts;
		const results = part!.addEach(this.layout.rowsOf(chunk));
		part!.spill();
		return this.versionedEach(results, chunk.rows);
	}

	/** The rows of the next result. */
	results(): Chunk[] {
		this.hasNewRows = false;
		const { emitChangelog, emit } = this.layout.params;
		const isUpdate = onlyUpdates(emit);
		if ((emitChangelog || isUpdate) && this.#saysSameAgain) return this.#sameAgain();
		if (emitChangelog) return this.#changelog();
		const chunks: Chunk[] = [];
		for (const { groups, picked } of isUpdate ? this.#changed() : this.#all()) chunks.push(...chunksOf(groups, picked));
		if (isUpdate) this.#settle();
		else if (emit.delta) {
			this.#parts = this.#parts.map((part) => {
				part.close();
				return new Groups(this.layout.groups);
			});
		}
		return this.versioned(chunks);
	}

	/** The hybrid table of Proton gives only groups that have rows, except for changes of a single input. */
	get #leavesEmptyOut(): boolean {
		return this.layout.params.hybrid && this.layout.groups.counts;
	}

	*#all(): Generator<PickedGroups> {
		const filled = this.#parts.filter((part) => part.size > 0);
		const pick = this.#leavesEmptyOut ? filledOf : allOf;
		if (filled.length > 1) yield* allOfResult(joinAll(this.layout.groups, [], filled), pick);
		else for (const view of (filled[0] ?? this.#parts[0]!).views()) yield pick(view);
	}

	*#changed(): Generator<PickedGroups> {
		const { keys, hybrid } = this.layout.params;
		if (this.#parts.length === 1) {
			for (const groups of this.#parts[0]!.views(true)) {
				yield { groups, picked: this.#isInTurn ? groups.changedInTurn() : groups.changedInOrder() };
			}
		} else if (hybrid && keys.length > 0) {
			yield* allOfResult(joinOwnChanges(this.layout.groups, this.#parts), this.#leavesEmptyOut ? filledOf : allOf);
		} else yield allOf(joinChanged(this.layout.groups, [], this.#parts, this.#isInTurn));
	}

	/**
	 * Proton can be asked for a result though nothing has changed since the last one, if a filter took all rows. Without keys it says the
	 * same again, unless there is a single input in memory. In a changelog of the hybrid table all groups come as if they were new.
	 */
	get #saysSameAgain(): boolean {
		const { keys, hybrid, emitChangelog } = this.layout.params;
		if (keys.length === 0 ? !hybrid && this.#parts.length === 1 : !hybrid || !emitChangelog) return false;
		return !this.isEmpty && !this.#parts.some((part) => part.hasChanges);
	}

	#sameAgain(): Chunk[] {
		const { keys, emitChangelog } = this.layout.params;
		const parts = this.#parts;
		const all = keys.length > 0 ? this.#all() : [allOf(parts.length > 1 ? joinAll(this.layout.groups, [], parts) : parts[0]!)];
		const chunks: Chunk[] = [];
		for (const { groups, picked } of all) chunks.push(...chunksOf(groups, picked));
		if (!emitChangelog) return this.versioned(chunks);
		return chunks.map(({ columns, rows }) => new Chunk([...columns, deltaColumn(1, rows)], rows));
	}

	#settle(): void {
		const { keys, onlyRealUpdates } = this.layout.params;
		this.#isInTurn = keys.length > 0 && onlyRealUpdates;
		for (const part of this.#parts) part.settle();
	}

	/** First what the last result said about the changed groups, to be taken back, and then what is true now. */
	#changelog(): Chunk[] {
		const { before, now } = this.#parts.length > 1 ? this.#joinedChanges() : this.#changes();
		const chunks: Chunk[] = [];
		for (const { columns, rows } of before) {
			chunks.push(new Chunk([...columns, deltaColumn(-1, rows)], rows, { consecutive: true, avoidWatermark: true }));
		}
		for (const { columns, rows } of now) chunks.push(new Chunk([...columns, deltaColumn(1, rows)], rows));
		if (chunks.length > 0) for (const part of this.#parts) part.keepPrevious();
		this.#settle();
		return chunks;
	}

	#changes(): { before: Iterable<Chunk>; now: Iterable<Chunk> } {
		const { keys, hybrid } = this.layout.params;
		const [part] = this.#parts;
		const before: Chunk[] = [];
		const now: Chunk[] = [];
		const seen: PickedGroups[] = [];
		for (const { groups, picked } of this.#changed()) {
			// The one group without keys is there even if it has no rows.
			const [old, filled] = keys.length > 0 ? [groups.filledBefore(picked), groups.filled(picked)] : [picked, picked];
			if (keys.length > 0 || groups.hasPrevious) before.push(...chunksOf(groups, old, true));
			now.push(...chunksOf(groups, filled));
			if (hybrid && keys.length > 0 && part!.keepsPrevious) seen.push({ groups, picked });
		}
		// The hybrid table of Proton removes groups without rows, but not yet at the first result.
		for (const { groups, picked } of seen) part!.forgetEmpty(groups, picked);
		// It says nothing at all if none of the changed groups has rows any more.
		return hybrid && now.length === 0 ? { before: [], now: [] } : { before, now };
	}

	#joinedChanges(): { before: Iterable<Chunk>; now: Iterable<Chunk> } {
		const { groups } = this.layout;
		const { keys, hybrid } = this.layout.params;
		const parts = this.#parts;
		const chunks = ({ groups: joined, picked }: PickedGroups): Iterable<Chunk> => chunksOf(joined, picked);
		if (hybrid && keys.length > 0) {
			if (!parts.some((part) => part.keepsPrevious)) {
				const now: Chunk[] = [];
				for (const all of allOfResult(joinAll(groups, [], parts), filledOf)) now.push(...chunks(all));
				return { before: [], now };
			}
			const old: Chunk[] = [];
			const current: Chunk[] = [];
			for (const some of changedTogether(groups, [], parts)) {
				const { before, now } = joinUntilChanged(groups, some);
				old.push(...chunks(filledOf(before)));
				current.push(...chunks(filledOf(now)));
			}
			return { before: old, now: current };
		}
		const before = joinPrevious(groups, parts, this.#isInTurn);
		// Groups that have lost all their rows are not left out of what is true now.
		return {
			before: chunks(hybrid ? allOf(before) : filledOf(before)),
			now: chunks(allOf(joinChanged(groups, [], parts, this.#isInTurn))),
		};
	}

	protected *saveGroups(output: ByteWriter): SavingSteps {
		output.u8(this.#isInTurn ? 1 : 0);
		for (const part of this.#parts) yield* part.save(output);
	}

	protected loadGroups(input: ByteReader, saved: SavedLayout): void {
		this.#isInTurn = input.u8() === 1;
		for (const part of this.#parts) part.load(input, saved);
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
		const results = this.#groups.addEach(this.layout.rowsOf(chunk));
		this.#groups.spill();
		return this.versionedEach(results, chunk.rows);
	}

	/** Results that functions have ready after the last rows; a group may have several, or none. */
	results(): Chunk | undefined {
		const [call] = this.layout.functions;
		const groups = this.#groups.changedInOrder();
		const { columns, rows } = repeating(() => this.#groups.columnsOfEach(groups, (state) => call!.flush!(state)));
		this.#groups.settle();
		this.#groups.spill();
		this.#added = undefined;
		return rows > 0 ? new Chunk(this.versionedEach(columns, rows), rows) : undefined;
	}

	protected *saveGroups(output: ByteWriter): SavingSteps {
		yield* this.#groups.save(output);
	}

	protected loadGroups(input: ByteReader, saved: SavedLayout): void {
		this.#groups.load(input, saved);
	}
}

/**
 * Proton merges the groups of a window that have changed into empty states for each result. Most functions give the same without that, but
 * others, such as `top_k`, take values that are equally good in another order then.
 */
const isSameWhenMerged = ({ name }: AggregateFunction): boolean =>
	/^(count|sum|avg|min|max|any|earliest|latest|arg_min|arg_max)(_if|_null)*$/.test(name);

/** Groups of a window with the values of `window_start` and `window_end`. */
interface PickedWindow extends PickedGroups {
	readonly values: readonly Column[];
}

/** The groups of a window or only those that have changed. They come in several parts if they do not fit into memory together. */
function* pickWindow(
	{ groups: layout, params }: AggregationLayout,
	inputs: readonly WindowGroups[],
	{ buckets: names }: WindowOfBuckets,
	onlyChanged: boolean,
): Generator<PickedWindow> {
	const bucketsOf = (input: WindowGroups): Bucket[] => names.flatMap((name) => input.bucket(name) ?? []);
	const pieces = inputs.map((input) => bucketsOf(input).map(({ groups }) => groups));
	const [some] = inputs.flatMap(bucketsOf);
	if (!some || (onlyChanged && !pieces.flat().some((piece) => piece.hasChanges))) return;
	const { window: values } = some;
	const [only] = pieces;
	if (inputs.length === 1 && only!.length === 1 && (!onlyChanged || params.hybrid || layout.functions.every(isSameWhenMerged))) {
		for (const groups of only![0]!.views(onlyChanged)) {
			yield { groups, picked: onlyChanged ? groups.inNewTable(groups.changedInOrder()) : groups.order(), values };
		}
		return;
	}
	const isWhole = names.length === 1;
	if (!isWhole && !params.hybrid && keepsPiecesApart(layout)) {
		const found = names.map((name) => inputs.flatMap((input) => input.bucket(name) ?? []));
		const wanted = found.filter((parts) => parts.length > 0 && (!onlyChanged || parts.some(({ groups }) => groups.hasChanges)));
		const apart = wanted.map((parts) => ({ window: parts[0]!.window, parts: parts.map(({ groups }) => groups) }));
		yield { ...allOf(joinPiecesApart(layout, apart, !onlyChanged && inputs.length > 1)), values };
		return;
	}
	// A piece alone says nothing about the window, so that its times do not count.
	const window = isWhole ? values : layout.windowTypes.map((type) => timeColumn(type, 0n));
	if (params.hybrid) {
		const all = pieces.flat();
		if (!onlyChanged) {
			for (const joined of allOfResult(joinAll(layout, window, all), allOf)) yield { ...joined, values };
			return;
		}
		for (const parts of changedTogether(layout, window, all)) {
			const ofInputs: Groups[][] = [];
			let next = 0;
			for (const { length } of pieces) ofInputs.push(parts.slice(next, (next += length)));
			yield { ...allOf(joinInputs(layout, window, ofInputs)), values };
		}
		return;
	}
	if (onlyChanged) {
		const all = names.flatMap((name) => inputs.flatMap((input) => input.bucket(name)?.groups ?? []));
		yield { ...allOf(joinChanged(layout, window, all, false)), values };
		return;
	}
	if (inputs.length === 1) {
		yield { ...allOf(joinAll(layout, window, only!)), values };
		return;
	}
	const filled = inputs.filter((input) => input.buckets.length > 0);
	const joined = names.flatMap((name) => {
		const parts = filled.flatMap((input) => input.bucket(name) ?? []);
		if (parts.length === 0) return [];
		return isWhole && filled.length === 1
			? parts[0]!.groups
			: joinAll(
					layout,
					parts[0]!.window,
					parts.map(({ groups }) => groups),
				);
	});
	yield { ...allOf(isWhole ? joined[0]! : joinAll(layout, window, joined)), values };
}

/** Groups by the windows of `tumble` and `hop`. */
export class WindowState extends AggregationState {
	/** One for each input, like those of {@link GlobalState}. */
	readonly #parts: readonly WindowGroups[];
	readonly #rule: WindowRule | undefined;
	readonly #onlyUpdates: boolean;

	constructor(layout: AggregationLayout, inputs = 1) {
		super(layout);
		const { emit, grouping } = layout.params;
		this.#parts = Array.from({ length: inputs }, () => new WindowGroups(layout.groups));
		this.#rule = emit.window!.kind === "session" ? undefined : windowRule(emit.window!, grouping === "window start");
		this.#onlyUpdates = onlyUpdates(emit);
	}

	get isEmpty(): boolean {
		return this.#parts.every((part) => part.buckets.length === 0);
	}

	/** The groups if there is only one input. */
	protected get groups(): WindowGroups {
		return this.#parts[0]!;
	}

	add(chunk: Chunk, input = 0): Watermark | undefined {
		this.hasNewRows = true;
		const part = this.#parts[input]!;
		part.add(this.layout.windowOf(chunk), this.layout.rowsOf(chunk));
		this.checkSize(part);
		return chunk.context?.watermark;
	}

	protected checkSize(part: WindowGroups): void {
		if (this.layout.params.maxRowsToGroupBy > 0) this.layout.checkSize(part.size);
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

	/** All windows that have rows, or have them from one input; oldest first. */
	windows(input?: number): WindowOfBuckets[] {
		if (input !== undefined || this.#parts.length === 1) return this.#rule!.windows(this.#parts[input ?? 0]!.buckets);
		const names = new Set(this.#parts.flatMap((part) => part.buckets));
		return this.#rule!.windows([...names].sort((a, b) => (a < b ? -1 : 1)));
	}

	/** The last window that has ended at a watermark. */
	lastClosed(watermark: Watermark): TimeRange | undefined {
		return this.#rule!.lastClosed(watermark);
	}

	/** The results of windows, one chunk for each that has any. With `countsAll` those without take a version too. */
	results(windows: readonly WindowOfBuckets[], countsAll = false): Chunk[] {
		this.hasNewRows = false;
		const isTumble = this.layout.params.emit.window!.kind === "tumble";
		const chunks: Chunk[] = [];
		for (const window of windows) {
			const parts: Chunk[] = [];
			for (const { groups, picked, values } of pickWindow(this.layout, this.#parts, window, this.#onlyUpdates)) {
				const rows = picked.length;
				if (rows === 0) continue;
				const times = isTumble ? values.map((value) => new ColumnConst(value, rows)) : this.layout.windowColumns(window, rows);
				parts.push(new Chunk([...times, ...groups.columns(picked)], rows));
			}
			if (parts.length > 0) chunks.push(...this.versioned(parts));
			else if (countsAll) this.skipVersion();
		}
		return chunks;
	}

	settle(windows: readonly WindowOfBuckets[]): void {
		if (this.#onlyUpdates) for (const part of this.#parts) part.settle(windows);
	}

	/** Forgets what no window needs any more after all that ended by the watermark were given. */
	removeExpired(watermark: Watermark): void {
		const last = watermark === TIMEOUT_WATERMARK ? watermark : this.#rule!.lastExpired(watermark);
		for (const part of this.#parts) part.removeUpTo(last);
	}

	protected *saveGroups(output: ByteWriter): SavingSteps {
		for (const part of this.#parts) yield* part.save(output);
	}

	protected loadGroups(input: ByteReader, saved: SavedLayout): void {
		for (const part of this.#parts) part.load(input, saved);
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
		this.checkSize(this.groups);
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

	protected override *saveGroups(output: ByteWriter): SavingSteps {
		yield* super.saveGroups(output);
		this.#sessions.save(output);
	}

	protected override loadGroups(input: ByteReader, saved: SavedLayout): void {
		super.loadGroups(input, saved);
		this.#sessions.load(input);
	}
}
