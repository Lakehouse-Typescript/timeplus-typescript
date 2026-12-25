import { DbError } from "./errors.ts";
import { formatReadableSize } from "./readable.ts";
import type { Settings } from "./settings.ts";

/** Proton takes notice of memory in steps of this size, so a query that needs less never fails. */
const NOTICED = 4 << 20;

/** The error for a query that uses more than `limit` bytes, the last `piece` of them just now. Nothing if it may. */
export function memoryError(used: number, piece: number, limit: number): DbError | undefined {
	if (used <= limit || used < NOTICED) return undefined;
	const [now, maximum] = [used, limit].map(formatReadableSize);
	const text = `would use ${now} (attempt to allocate chunk of ${Math.ceil(piece)} bytes), maximum: ${maximum}.`;
	return new DbError("MEMORY_LIMIT_EXCEEDED", `Query memory limit exceeded: ${text}`);
}

/** Throws if one value or column alone takes more than `max_memory_usage`. */
export function checkMemory(bytes: number, settings: Settings): void {
	if (bytes < NOTICED) return;
	const limit = settings.number("max_memory_usage");
	const error = limit > 0 && memoryError(bytes, bytes, limit);
	if (error) throw error;
}
