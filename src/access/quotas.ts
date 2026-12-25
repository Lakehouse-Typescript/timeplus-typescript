import { DbError } from "../common/errors.ts";
import { quotaResources } from "../parser/access-entities.ts";
import type { QuotaLimits } from "../parser/ast.ts";
import { backQuote } from "../parser/quoting.ts";
import type { Quota } from "./entities.ts";
import type { AccessStorages } from "./storage.ts";

/** Counts what users do, and stops them when they have done as much as their quotas allow. */

export type QuotaResource =
	| "queries"
	| "query_selects"
	| "query_inserts"
	| "errors"
	| "result_rows"
	| "result_bytes"
	| "read_rows"
	| "read_bytes"
	| "execution_time"
	| "written_bytes";

/** What has been done since the interval began. */
export class QuotaInterval {
	readonly seconds: number;
	readonly max: Readonly<Record<string, number>>;
	used: Record<string, number> = {};
	/** Milliseconds since 1970. */
	#end: number;

	constructor({ seconds, randomized, max }: QuotaLimits, before?: QuotaInterval) {
		this.seconds = seconds;
		this.max = max ?? {};
		this.#end = randomized ? Math.random() * seconds * 1000 : 0;
		if (before) {
			this.used = before.used;
			this.#end = before.#end;
		} else this.#goOn();
	}

	/** The end of the interval that runs now. */
	get end(): number {
		this.#goOn();
		return this.#end;
	}

	/** Starts a new interval, with nothing done, if the last is over. */
	#goOn(): void {
		const now = Date.now();
		if (now >= this.#end) {
			const length = this.seconds * 1000;
			this.#end += Math.floor((now - this.#end + length) / length) * length;
			this.used = {};
		}
	}

	/** How much has been done in the interval that runs now. */
	amountOf(resource: QuotaResource): number {
		return this.end > 0 ? (this.used[resource] ?? 0) : 0;
	}
}

const numberText = (value: number): string => (Number.isInteger(value) ? String(value) : value.toPrecision(17).replace(/\.?0+$/, ""));

/** What everybody with the same key of a quota has done together. */
export class QuotaUsage {
	readonly id: string;
	readonly name: string;
	readonly key: string;
	/** The longest first. */
	readonly intervals: readonly QuotaInterval[];
	readonly #timeText: (milliseconds: number) => string;

	constructor(id: string, { name }: Quota, key: string, intervals: readonly QuotaInterval[], timeText: (milliseconds: number) => string) {
		this.id = id;
		this.name = name;
		this.key = key;
		this.intervals = intervals;
		this.#timeText = timeText;
	}

	/** Counts something. Throws if that is too much. */
	use(user: string, resource: QuotaResource, amount: number, throws = true): void {
		for (const interval of this.intervals) {
			const { used, max } = interval;
			const sum = (used[resource] ?? 0) + amount;
			used[resource] = sum;
			if (!max[resource] || sum <= max[resource]) continue;
			const { end } = interval;
			// The counters start again with this if the interval was over.
			if (interval.used !== used) interval.used[resource] = amount;
			const now = interval.used[resource]!;
			if (throws && now > max[resource]) this.#refuse(user, resource, now, interval, end);
		}
	}

	/** Throws if more than allowed has been done before. */
	check(user: string, resource: QuotaResource): void {
		for (const interval of this.intervals) {
			const { end, used, max } = interval;
			const sum = used[resource] ?? 0;
			if (max[resource] && sum > max[resource]) this.#refuse(user, resource, sum, interval, end);
		}
	}

	#refuse(user: string, resource: QuotaResource, sum: number, { seconds, max }: QuotaInterval, end: number): never {
		throw new DbError(
			"QUOTA_EXCEEDED",
			`Quota for user ${backQuote(user)} for ${seconds}s has been exceeded: ${resource} = ${numberText(sum)}/${numberText(max[resource]!)}. ` +
				`Interval will end at ${this.#timeText(end)}. Name of quota template: ${backQuote(this.name)}`,
		);
	}
}

/** Who asks. */
export interface QuotaClient {
	readonly user: string;
	readonly address: string;
	readonly forwardedAddress: string;
	readonly clientKey: string;
}

function keyFor({ name, keyType }: Quota, { user, address, forwardedAddress, clientKey }: QuotaClient): string {
	switch (keyType) {
		case "user_name":
			return user;
		case "ip_address":
			return address;
		case "forwarded_ip_address":
			return forwardedAddress;
		case "client_key":
			if (clientKey !== "") return clientKey;
			throw new DbError("QUOTA_REQUIRES_CLIENT_KEY", `Quota ${name} (for user ${user}) requires a client supplied key.`);
		case "client_key_or_user_name":
			return clientKey || user;
		case "client_key_or_ip_address":
			return clientKey || address;
		default:
			return "";
	}
}

export class QuotaUsages {
	readonly #storages: AccessStorages;
	readonly #timeText: (milliseconds: number) => string;
	readonly #byQuota = new Map<string, { quota: Quota; byKey: Map<string, QuotaUsage> }>();

	constructor(storages: AccessStorages, timeText: (milliseconds: number) => string) {
		this.#storages = storages;
		this.#timeText = timeText;
	}

	/** The counters of a quota for a client. A quota that has changed goes on with what was used before. */
	of(id: string, quota: Quota, client: QuotaClient): QuotaUsage {
		const key = keyFor(quota, client);
		let entry = this.#byQuota.get(id);
		if (!entry) {
			entry = { quota, byKey: new Map() };
			this.#byQuota.set(id, entry);
		}
		this.#renew(id, entry, quota);
		let usage = entry.byKey.get(key);
		if (!usage) {
			usage = this.#build(id, quota, key);
			entry.byKey.set(key, usage);
		}
		return usage;
	}

	/** Counters of all quotas that are in use. */
	*all(): Generator<QuotaUsage> {
		for (const [id, entry] of this.#byQuota) {
			const quota = this.#storages.read("quota", id);
			if (!quota) this.#byQuota.delete(id);
			else {
				this.#renew(id, entry, quota);
				yield* entry.byKey.values();
			}
		}
	}

	#renew(id: string, entry: { quota: Quota; byKey: Map<string, QuotaUsage> }, quota: Quota): void {
		if (entry.quota === quota) return;
		entry.quota = quota;
		for (const [key, usage] of entry.byKey) entry.byKey.set(key, this.#build(id, quota, key, usage));
	}

	#build(id: string, quota: Quota, key: string, before?: QuotaUsage): QuotaUsage {
		const old = new Map(before?.intervals.map((interval) => [interval.seconds, interval]));
		const intervals = quota.limits.map((limit) => new QuotaInterval(limit, old.get(limit.seconds)));
		return new QuotaUsage(
			id,
			quota,
			key,
			intervals.sort((a, b) => b.seconds - a.seconds),
			this.#timeText,
		);
	}
}

/** All that can be limited, in the order of the columns of `system.quota_usage`. */
export const resources = quotaResources as readonly QuotaResource[];
