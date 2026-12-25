import { constants, type PerformanceEntry, PerformanceObserver } from "node:perf_hooks";
import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const { NODE_PERFORMANCE_GC_MAJOR, NODE_PERFORMANCE_GC_FLAGS_FORCED } = constants;

/** Bytes for new objects. They are no part of the limit that ends the process. */
const NEW_OBJECTS = 64 << 20;
/** The part of the memory for objects that may be in use. */
const MOST = 0.88;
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
	readonly #collect = garbageCollector();
	/** Until then a query may be about to end. */
	#isPatientUntil = 0;
	/** Until then all garbage is collected only if Node.js has done the same, which keeps what became garbage in the meantime. */
	#restsUntil = 0;

	constructor(isFull: (used: number, limit: number) => void) {
		this.#observer = new PerformanceObserver((list) => {
			const start = performance.now();
			if (start < this.#isPatientUntil || !this.#excess()) return;
			const entries = list.getEntries() as (PerformanceEntry & { readonly detail?: { readonly kind?: number; readonly flags?: number } })[];
			const isNeeded = entries.some(
				({ detail }) => detail?.kind === NODE_PERFORMANCE_GC_MAJOR && detail.flags !== NODE_PERFORMANCE_GC_FLAGS_FORCED,
			);
			if (start < this.#restsUntil && !isNeeded) return;
			this.#collect();
			const end = performance.now();
			this.#restsUntil = end + (end - start) * REST;
			const excess = this.#excess();
			if (!excess) return;
			this.#isPatientUntil = end + PATIENCE;
			isFull(excess.used, excess.limit);
		});
		this.#observer.observe({ entryTypes: ["gc"] });
	}

	#excess(): { used: number; limit: number } | undefined {
		const { used_heap_size: used, heap_size_limit: size } = getHeapStatistics();
		const limit = Math.trunc((size - NEW_OBJECTS) * MOST);
		return used > limit ? { used, limit } : undefined;
	}

	stop(): void {
		this.#observer.disconnect();
	}
}
