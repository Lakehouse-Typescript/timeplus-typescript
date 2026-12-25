import { Block } from "../../common/block.ts";
import type { EventCounters, ProfileEvent } from "../../common/counters.ts";
import { parseType, types } from "../../types/index.ts";

const typeOfEvent = parseType("enum8('increment' = 1, 'gauge' = 2)");
const dateTime = parseType("datetime");
const INCREMENT = 1;
const GAUGE = 2;

/** What a query has done, told again and again while it runs: always what has come since the last time. */
export class ProfileEventsReport {
	readonly #counters: EventCounters;
	readonly #hostName: string;
	readonly #sent = new Map<ProfileEvent, number>();

	constructor(counters: EventCounters, hostName: string) {
		this.#counters = counters;
		this.#hostName = hostName;
	}

	next(): Block {
		const names: string[] = [];
		const values: bigint[] = [];
		for (const [name, count] of this.#counters) {
			const more = count - (this.#sent.get(name) ?? 0);
			if (more === 0) continue;
			this.#sent.set(name, count);
			names.push(name);
			values.push(BigInt(Math.trunc(more)));
		}
		const events = names.length;
		names.push("MemoryTrackerUsage");
		values.push(0n);
		const rows = names.length;
		return new Block([
			{ name: "host_name", type: types.string, column: types.string.constant(this.#hostName, rows).full() },
			{ name: "current_time", type: dateTime, column: dateTime.constant(Math.trunc(Date.now() / 1000), rows).full() },
			{ name: "thread_id", type: types.uint64, column: types.uint64.constant(0n, rows).full() },
			{ name: "type", type: typeOfEvent, column: typeOfEvent.columnOf(names.map((_, i) => (i < events ? INCREMENT : GAUGE))) },
			{ name: "name", type: types.string, column: types.string.columnOf(names) },
			{ name: "value", type: types.int64, column: types.int64.columnOf(values) },
		]);
	}
}
