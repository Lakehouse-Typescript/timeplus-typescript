import { DbError } from "./errors.ts";
import { formatReadableSize } from "./readable.ts";
import type { Settings } from "./settings.ts";

/** Proton takes notice of memory in steps of this size, so a query that needs less never fails. */
const NOTICED = 4 << 20;

export const isTooMuch = (used: number, limit: number): boolean => used > limit && used >= NOTICED;

/** Whose memory is limited; the query of a user that takes the most is picked if it is too much. */
type Owner = "Query" | "User" | "User, picked";

/** The error for a query that uses more than `limit` bytes, the last `piece` of them just now. Nothing if it may. */
export function memoryError(used: number, piece: number, limit: number, owner: Owner = "Query"): DbError | undefined {
	if (!isTooMuch(used, limit)) return undefined;
	const [now, maximum] = [used, limit].map(formatReadableSize);
	const decision = owner === "User, picked" ? " OvercommitTracker decision: Query was selected to stop by OvercommitTracker" : "";
	const text = `would use ${now} (attempt to allocate chunk of ${Math.ceil(piece)} bytes), maximum: ${maximum}.${decision}`;
	return new DbError("MEMORY_LIMIT_EXCEEDED", `${owner === "Query" ? owner : "User"} memory limit exceeded: ${text}`);
}

/** Whether queries with these settings have any limit. */
export const limitsMemory = (settings: Settings): boolean =>
	settings.number("max_memory_usage") > 0 || settings.number("max_memory_usage_for_user") > 0;

/** Whether the query of a user that takes the most is stopped, and not the one that happens to need more. */
export const picksQueries = (settings: Settings): boolean =>
	settings.number("memory_overcommit_ratio_denominator") > 0 && settings.number("memory_usage_overcommit_max_wait_microseconds") > 0;

/** Throws if one value or column alone takes more than `max_memory_usage` or `max_memory_usage_for_user`. */
export function checkMemory(bytes: number, settings: Settings): void {
	if (bytes < NOTICED) return;
	const limit = settings.number("max_memory_usage");
	const limitOfUser = settings.number("max_memory_usage_for_user");
	const error =
		(limit > 0 && memoryError(bytes, bytes, limit)) ||
		(limitOfUser > 0 && memoryError(bytes, bytes, limitOfUser, picksQueries(settings) ? "User, picked" : "User"));
	if (error) throw error;
}
