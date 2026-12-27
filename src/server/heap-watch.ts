import { constants, type PerformanceEntry, PerformanceObserver } from "node:perf_hooks";
import { getHeapSpaceStatistics, getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const { NODE_PERFORMANCE_GC_MAJOR, NODE_PERFORMANCE_GC_FLAGS_FORCED } = constants;

/** A block of groups can allocate this much between two notifications of garbage collection. */
const BLOCK_RESERVE = 96 << 20;
/** Recheck immediately when another block is consuming the remaining headroom. */
const GROWTH = 8 << 20;
/** Milliseconds in which a query that has to end gives its memory back. */
const PATIENCE = 200;
/** For so many times as long as it took to collect all garbage, that is not done again. */
const REST = 5;

/** Makes a function that collects all garbage at once. */
export function garbageCollector(): () => void {
	setFlagsFromString("--expose-gc");
	const collect = runInNewContext("gc") as () => void;
	// Code of users that runs in contexts of its own is not to have it.
	setFlagsFromString("--no-expose-gc");
	return collect;
}

/**
 * Calls `isFull` when objects of JavaScript take almost all of the memory that there is for them. If they get all of it, Node.js ends the
 * process. This is looked at whenever garbage is collected. Old garbage may still be there then, such as that of a query which has just
 * ended, so all of it goes before anybody is told.
 */
export class HeapWatch {
	readonly #observer: PerformanceObserver;
	readonly #isFull: (used: number, limit: number) => void;
	#nextCheck = 0;
	readonly #collect = garbageCollector();
	/** The young generation grows as the server runs and may shrink again after a collection. */
	#young = 64 << 20;
	/** Until then a query may be about to end. */
	#isPatientUntil = 0;
	/** Memory still held by the query that was just stopped. */
	#endingBytes = 0;
	/** Avoid repeated full collections unless the heap keeps growing. */
	#restsUntil = 0;

	constructor(isFull: (used: number, limit: number) => void) {
		this.#isFull = isFull;
		this.#observer = new PerformanceObserver((list) => {
			const entries = list.getEntries() as (PerformanceEntry & { readonly detail?: { readonly kind?: number; readonly flags?: number } })[];
			this.check(
				entries.some(({ detail }) => detail?.kind === NODE_PERFORMANCE_GC_MAJOR && detail.flags !== NODE_PERFORMANCE_GC_FLAGS_FORCED),
			);
		});
		this.#observer.observe({ entryTypes: ["gc"] });
	}

	/** GC notifications can arrive several blocks late. Sample between blocks too, at most once per millisecond. */
	check(major = false): void {
		const start = performance.now();
		if (!major && start < this.#nextCheck) return;
		this.#nextCheck = start + 1;
		const pressure = this.#excess();
		if (!pressure) {
			this.#isPatientUntil = 0;
			return;
		}
		// A slow collection can outlast a fixed grace period. Do not charge the same objects to the next query.
		const waiting = start < this.#isPatientUntil;
		if (waiting && pressure.used <= this.#endingBytes + GROWTH) return;
		if (!major && start < this.#restsUntil && pressure.used < pressure.limit + GROWTH) return;
		this.#collect();
		const end = performance.now();
		this.#restsUntil = end + (end - start) * REST;
		const excess = this.#excess();
		if (!excess) {
			this.#isPatientUntil = 0;
			return;
		}
		if (waiting && excess.used <= this.#endingBytes + GROWTH) return;
		this.#endingBytes = excess.used;
		this.#isPatientUntil = Math.max(end + PATIENCE, this.#restsUntil);
		this.#isFull(excess.used, excess.limit);
	}

	#excess(): { used: number; limit: number } | undefined {
		const { used_heap_size: used, heap_size_limit: size } = getHeapStatistics();
		// V8 includes three semi-spaces in the heap limit. new_space accounts for two of them.
		const young = getHeapSpaceStatistics().find((space) => space.space_name === "new_space");
		if (young) this.#young = Math.max(this.#young, (young.space_size * 3) / 2);
		const old = size - this.#young;
		const reserve = Math.max(old * 0.12, Math.min(BLOCK_RESERVE, old / 3));
		const limit = Math.trunc(old - reserve);
		return used > limit ? { used, limit } : undefined;
	}

	stop(): void {
		this.#observer.disconnect();
	}
}
