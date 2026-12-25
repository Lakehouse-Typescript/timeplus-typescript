import type { DbError } from "./errors.ts";
import { profileEvents } from "./event-names.ts";

export type ProfileEvent = keyof typeof profileEvents;

/** Counts what happens. What is counted for a query counts for the engine too. */
export class EventCounters {
	readonly #counts = new Map<ProfileEvent, number>();
	readonly #parent: EventCounters | undefined;

	constructor(parent?: EventCounters) {
		this.#parent = parent;
	}

	add(event: ProfileEvent, count = 1): void {
		if (count === 0) return;
		this.#counts.set(event, this.get(event) + count);
		this.#parent?.add(event, count);
	}

	get(event: ProfileEvent): number {
		return this.#counts.get(event) ?? 0;
	}

	/** Events that have happened, in the order of the list. */
	*[Symbol.iterator](): Generator<[event: ProfileEvent, count: number], void> {
		for (const event of Object.keys(profileEvents) as ProfileEvent[]) if (this.#counts.has(event)) yield [event, this.get(event)];
	}
}

export interface ErrorCount {
	readonly name: string;
	readonly code: number;
	count: number;
	/** Milliseconds since 1970. */
	lastTime: number;
	lastMessage: string;
}

/** The errors of an engine, each with its last message. */
export class ErrorCounts {
	readonly #counts = new Map<number, ErrorCount>();

	add({ code, codeName, message, place = "" }: DbError): void {
		const known = this.#counts.get(code) ?? { name: codeName, code, count: 0, lastTime: 0, lastMessage: "" };
		known.count++;
		known.lastTime = Date.now();
		known.lastMessage = message + place;
		this.#counts.set(code, known);
	}

	/** By their numbers. */
	list(): ErrorCount[] {
		return [...this.#counts.values()].sort((a, b) => a.code - b.code);
	}
}
