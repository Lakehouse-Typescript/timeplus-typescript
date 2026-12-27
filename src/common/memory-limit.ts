import { DbError } from "./errors.ts";
import { formatReadableSize } from "./readable.ts";
import type { Settings } from "./settings.ts";

/** Proton takes notice of memory in steps of this size, so a query that needs less never fails. */
const NOTICED = 4 << 20;

export const isTooMuch = (used: number, limit: number): boolean => used > limit && used >= NOTICED;

/** What a server allows, in bytes. 0 is no limit. */
export interface MemoryLimits {
	/** For all queries together. */
	readonly total: number;
	/** For a query without `max_memory_usage`. */
	readonly query: number;
	/** No merge begins while those that run have this much. */
	readonly merges: number;
	/** Check the server heap between blocks, even when the event loop is busy. */
	checkHeap?: () => void;
}

/** Whose memory is limited. */
type Owner = "Query" | "User" | "(total)";

/** All memory of the process; 0 where nobody tells it. */
const residentBytes = (): number => (globalThis as { process?: NodeJS.Process }).process?.memoryUsage?.rss() ?? 0;

/**
 * The error for a query that uses more than `limit` bytes, the last `piece` of them just now. Nothing if it may. If several queries share the
 * limit, the one that takes the most can be `picked` to end.
 */
export function memoryError(used: number, piece: number, limit: number, owner: Owner = "Query", picked = false): DbError | undefined {
	if (!isTooMuch(used, limit)) return undefined;
	const [now, maximum] = [used, limit].map(formatReadableSize);
	const decision = picked ? " OvercommitTracker decision: Query was selected to stop by OvercommitTracker" : "";
	const resident = owner === "(total)" ? `, current RSS: ${formatReadableSize(residentBytes())}` : "";
	const text = `would use ${now} (attempt to allocate chunk of ${Math.ceil(piece)} bytes)${resident}, maximum: ${maximum}.${decision}`;
	return new DbError("MEMORY_LIMIT_EXCEEDED", `${owner} memory limit exceeded: ${text}`);
}

/** Whether queries with these settings have any limit. */
export const limitsMemory = (settings: Settings): boolean =>
	settings.number("max_memory_usage") > 0 || settings.number("max_memory_usage_for_user") > 0;

/** Whether the query that takes the most is stopped, and not the one that happens to need more. `fair` is what each may take. */
export const picksQueries = (settings: Settings, fair = settings.number("memory_overcommit_ratio_denominator")): boolean =>
	fair > 0 && settings.number("memory_usage_overcommit_max_wait_microseconds") > 0;

/** Throws if one value or column alone takes more than `max_memory_usage` or `max_memory_usage_for_user`. */
export function checkMemory(bytes: number, settings: Settings): void {
	if (bytes < NOTICED) return;
	const limit = settings.number("max_memory_usage");
	const limitOfUser = settings.number("max_memory_usage_for_user");
	const error =
		(limit > 0 && memoryError(bytes, bytes, limit)) ||
		(limitOfUser > 0 && memoryError(bytes, bytes, limitOfUser, "User", picksQueries(settings)));
	if (error) throw error;
}
