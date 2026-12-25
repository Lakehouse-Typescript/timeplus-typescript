import type { AggregateFunction, GroupedStates } from "../aggregates/aggregate-function.ts";
import type { DbError } from "../common/errors.ts";
import { memoryError } from "../common/memory-limit.ts";
import type { Settings } from "../common/settings.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { Chunk } from "./chunk.ts";
import { fixedBytes } from "./lanes.ts";
import type { Operator } from "./operator.ts";
import type { SharedMemory } from "./shared-memory.ts";
import type { SortingSettings } from "./steps/sorting.ts";

/** States of this many groups are looked at to estimate those of all. */
const SAMPLE = 100;
/** Bytes of an entry of a map in states of `sum_map`, about. */
const MAP_ENTRY = 200;
/** Memory for strings and lists is taken in pieces that double up to this size. */
const LARGEST_PIECE = 128 << 20;

/** Settings that tell from which size on Proton puts data of an operator on disk. Where there is no disk, only as much as that counts. */
const onDisk: Readonly<Record<string, string>> = {
	AggregatingTransform: "max_bytes_before_external_group_by",
	MergeSortingTransform: "max_bytes_before_external_sort",
};

/** An error for too much memory, and the operator that takes most of it. */
export interface TooMuchMemory {
	readonly error: DbError;
	readonly operator: Operator;
}

/** Watches over the memory of a query. Only what operators keep between chunks and the last chunk count, and both are known just roughly. */
export class MemoryLimit {
	readonly #limit: number;
	readonly #operators: readonly Operator[];
	readonly #settings: Settings;
	readonly #withoutDisk: boolean;
	/** What each operator kept when it was looked at for the last time. */
	readonly #known = new Map<Operator, number>();
	readonly #context: QueryContext;
	/** What it has a share of. */
	readonly #shared: readonly SharedMemory[];
	/** What {@link #shared} was told of. */
	#told = 0;

	/** With `withoutDisk`, what would be on a disk is in memory. */
	constructor(context: QueryContext, operators: readonly Operator[], withoutDisk: boolean, shared: readonly SharedMemory[]) {
		const { settings } = context;
		this.#context = context;
		this.#shared = shared;
		this.#limit = settings.number("max_memory_usage") || context.engine.memoryLimits?.query || 0;
		this.#withoutDisk = withoutDisk;
		this.#settings = settings;
		this.#operators = operators;
	}

	#heldBy(operator: Operator): number {
		const bytes = operator.heldBytes();
		const name = this.#withoutDisk && onDisk[operator.name];
		const most = name && bytes > 0 ? this.#settings.number(name) : 0;
		return most > 0 ? Math.min(bytes, most) : bytes;
	}

	/** Must be called for each chunk that an operator gives. */
	check(giver: Operator, chunk: Chunk): TooMuchMemory | undefined {
		let used = chunk.byteSize;
		let most = used;
		let piece = used;
		let operator = giver;
		for (const each of this.#operators) {
			const bytes = this.#heldBy(each);
			if (bytes === 0) continue;
			used += bytes;
			piece = Math.max(piece, bytes - (this.#known.get(each) ?? 0));
			this.#known.set(each, bytes);
			if (bytes <= most) continue;
			most = bytes;
			operator = each;
		}
		let error = this.#limit > 0 ? memoryError(used, piece, this.#limit) : undefined;
		for (const shared of this.#shared) {
			const found = shared.add(this.#context, used - this.#told, piece);
			error ??= found;
		}
		this.#told = used;
		return error && { error, operator };
	}

	/** Must be called when the operators have ended. */
	release(): void {
		for (const shared of this.#shared) shared.add(this.#context, -this.#told, 0);
		this.#told = 0;
	}
}

/** What Proton keeps for `ORDER BY`. With a limit it throws the rows behind it away, but only from a certain size on, and just while that helps. */
export class SortMemory {
	bytes = 0;
	readonly #limit: number;
	readonly #settings: SortingSettings;
	#rows = 0;
	#remerges: boolean;

	constructor(limit: number, settings: SortingSettings) {
		this.#limit = limit;
		this.#settings = settings;
		this.#remerges = limit > 0 && settings.remergeFrom > 0;
	}

	add(rows: number, bytes: number): void {
		this.#rows += rows;
		this.bytes += bytes;
		const { maxBlockSize, remergeFrom, remergeRatio } = this.#settings;
		if (!this.#remerges || this.#rows <= 2 * this.#limit || this.bytes <= remergeFrom) return;
		const before = Math.ceil(this.#rows / maxBlockSize);
		const after = Math.ceil(this.#limit / maxBlockSize);
		this.#remerges = after * remergeRatio < before;
		this.#rows = this.#limit;
		this.bytes *= after / before;
	}

	reset(): void {
		this.bytes = 0;
		this.#rows = 0;
	}
}

/** Bytes that are taken for a number of bytes that come little by little. */
export function takenBytes(bytes: number): number {
	let taken = 0;
	for (let piece = 4096; taken < bytes; piece = Math.min(piece * 2, LARGEST_PIECE)) taken += piece;
	return taken;
}

/** Bytes of a hash table that doubles whenever half of it is full. */
function tableBytes(size: number, cell: number): number {
	return size === 0 ? 0 : cell * 2 ** (Math.ceil(Math.log2(size)) + 1);
}

/** The state has all values of its group. */
export function keepsValues({ name, parameters }: AggregateFunction): boolean {
	return (/^group_(array|concat)/.test(name) && parameters.length === 0) || /^(quantiles?|median)_exact/.test(name);
}

/** The bytes of all states of a function, where `values` are the bytes of the values that it has got if it keeps them. */
export function stateBytes(call: AggregateFunction, states: GroupedStates, groups: number, values: number): number {
	if (keepsValues(call)) return takenBytes(values);
	const cell = call.argumentTypes.every((type) => fixedBytes(type) <= 8) ? 8 : 16;
	const count = Math.min(groups, SAMPLE);
	let bytes = 0;
	for (let group = 0; group < count; group++) {
		const { size, map } = (states.get(group) ?? {}) as { readonly size?: unknown; readonly map?: unknown };
		if (map instanceof Map) bytes += map.size * MAP_ENTRY;
		else bytes += typeof size === "number" ? tableBytes(size, cell) : cell;
	}
	return count === 0 ? 0 : (bytes / count) * groups;
}
