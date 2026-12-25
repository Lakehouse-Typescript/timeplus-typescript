import { constants, type PerformanceEntry, PerformanceObserver } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";

/** Bytes for new objects. They are no part of the limit that ends the process. */
const NEW_OBJECTS = 64 << 20;
/** The part of the memory for objects that may be in use. V8 collects garbage long before unless almost all of that is needed. */
const MOST = 0.88;
/** Milliseconds in which a query that has to end gives its memory back. */
const PATIENCE = 200;

/**
 * Calls `isFull` when objects of JavaScript take almost all of the memory that there is for them. If they get all of it, Node.js ends the
 * process. This is looked at whenever garbage is collected.
 */
export class HeapWatch {
	readonly #observer: PerformanceObserver;
	/** From when on a full collection tells whether the last call has helped. */
	#waitsUntil = 0;

	constructor(isFull: (used: number, limit: number) => void) {
		this.#observer = new PerformanceObserver((list) => {
			const entries = list.getEntries() as (PerformanceEntry & { detail?: { kind?: number } })[];
			const isOver = ({ detail, startTime }: (typeof entries)[number]): boolean =>
				detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR && startTime >= this.#waitsUntil;
			if (this.#waitsUntil > 0 && !entries.some(isOver)) return;
			this.#waitsUntil = 0;
			const { used_heap_size: used, heap_size_limit: size } = getHeapStatistics();
			const limit = Math.trunc((size - NEW_OBJECTS) * MOST);
			if (used <= limit) return;
			this.#waitsUntil = performance.now() + PATIENCE;
			isFull(used, limit);
		});
		this.#observer.observe({ entryTypes: ["gc"] });
	}

	stop(): void {
		this.#observer.disconnect();
	}
}
