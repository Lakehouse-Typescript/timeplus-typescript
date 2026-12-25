import type { ProfileEvent } from "../common/counters.ts";
import { Throttler } from "../common/throttler.ts";
import type { Engine, QueryContext } from "./context.ts";

/** How fast queries may read and write the files of tables, and objects in S3. */

interface Limit {
	/** `<setting>_for_server` in the configuration is the limit for all queries together. */
	readonly setting: string;
	readonly events: string;
}

const limits = {
	"local read": { setting: "max_local_read_bandwidth", events: "LocalReadThrottler" },
	"local write": { setting: "max_local_write_bandwidth", events: "LocalWriteThrottler" },
	"remote read": { setting: "max_remote_read_network_bandwidth", events: "RemoteReadThrottler" },
	"remote write": { setting: "max_remote_write_network_bandwidth", events: "RemoteWriteThrottler" },
} as const satisfies Record<string, Limit>;

export type Traffic = keyof typeof limits;

const shared = new WeakMap<Engine | QueryContext, Map<Traffic, Throttler | undefined>>();

function throttlerOf(owner: Engine | QueryContext, traffic: Traffic, make: () => Throttler | undefined): Throttler | undefined {
	let known = shared.get(owner);
	if (!known) shared.set(owner, (known = new Map()));
	if (!known.has(traffic)) known.set(traffic, make());
	return known.get(traffic);
}

const eventsOf = (name: string): { amount: ProfileEvent; wait: ProfileEvent } => ({
	amount: `${name}Bytes` as ProfileEvent,
	wait: `${name}SleepMicroseconds` as ProfileEvent,
});

/** What slows down a query, or nothing if there is no limit. All of the query shares it. */
export function bandwidth({ root, engine, settings }: QueryContext, traffic: Traffic): Throttler | undefined {
	const { setting, events } = limits[traffic];
	return throttlerOf(root, traffic, () => {
		const all = throttlerOf(engine, traffic, () => {
			const speed = Number(engine.serverSettings?.get(`${setting}_for_server`) ?? 0);
			return speed > 0 ? new Throttler({ speed, events: eventsOf(events) }) : undefined;
		});
		const speed = settings.number(setting);
		return speed > 0 ? new Throttler({ speed, parent: all, events: eventsOf(`Query${events}`) }) : all;
	});
}
