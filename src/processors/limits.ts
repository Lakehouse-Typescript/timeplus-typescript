import type { ErrorCodeName } from "../common/error-codes.ts";
import { DbError } from "../common/errors.ts";
import { formatReadableQuantity, formatReadableSize } from "../common/readable.ts";
import type { Settings } from "../common/settings.ts";
import type { SizeLimits } from "./descriptions.ts";

export const noLimits: SizeLimits = { maxRows: 0, maxBytes: 0, overflow: "throw" };

/** Tells whether a size is below the limits. From them on some steps go over to files. */
export const fits = ({ maxRows, maxBytes }: SizeLimits, rows: number, bytes: number): boolean =>
	(maxRows === 0 || rows < maxRows) && (maxBytes === 0 || bytes < maxBytes);

/** Checks a size. Returns false if no more rows should be taken in. */
export function checkSize(
	limits: SizeLimits,
	rows: number,
	bytes: number,
	what: string,
	rowsCode: ErrorCodeName,
	bytesCode: ErrorCodeName = rowsCode,
): boolean {
	const { maxRows, maxBytes } = limits;
	if (limits.overflow === "break") return fits(limits, rows, bytes);
	if (maxRows > 0 && rows > maxRows) {
		const [most, current] = [maxRows, rows].map(formatReadableQuantity);
		throw new DbError(rowsCode, `Limit for ${what} exceeded, max rows: ${most}, current rows: ${current}`);
	}
	if (maxBytes > 0 && bytes > maxBytes) {
		const [most, current] = [maxBytes, bytes].map(formatReadableSize);
		throw new DbError(bytesCode, `Limit for ${what} exceeded, max bytes: ${most}, current bytes: ${current}`);
	}
	return true;
}

/** The limits of settings such as `max_rows_to_sort`, `max_bytes_to_sort` and `sort_overflow_mode`. */
export function sizeLimits(settings: Settings, rows: string, bytes: string, mode: string): SizeLimits {
	return {
		maxRows: settings.number(rows),
		maxBytes: settings.number(bytes),
		overflow: settings.string(mode) === "break" ? "break" : "throw",
	};
}

/** `max_execution_time` and the least and the greatest speed of reading. */
export class SpeedLimits {
	readonly #seconds: number;
	readonly #overflow: "throw" | "break";
	readonly #minRows: number;
	readonly #minBytes: number;
	readonly #maxRows: number;
	readonly #maxBytes: number;
	readonly #checkAfter: number;

	constructor(settings: Settings) {
		this.#seconds = settings.number("max_execution_time");
		this.#overflow = settings.string("timeout_overflow_mode") === "break" ? "break" : "throw";
		this.#minRows = settings.number("min_execution_speed");
		this.#minBytes = settings.number("min_execution_speed_bytes");
		this.#maxRows = settings.number("max_execution_speed");
		this.#maxBytes = settings.number("max_execution_speed_bytes");
		this.#checkAfter = settings.number("timeout_before_checking_execution_speed");
	}

	/** Returns false if the query should stop reading. */
	checkTime(elapsed: number): boolean {
		if (this.#seconds === 0 || elapsed <= this.#seconds) return true;
		if (this.#overflow === "break") return false;
		throw new DbError("TIMEOUT_EXCEEDED", `Timeout exceeded: elapsed ${elapsed} seconds, maximum: ${this.#seconds}`);
	}

	/** Seconds to wait before more is read. Throws if the query is too slow. */
	checkSpeed(rows: number, bytes: number, totalRows: number, elapsed: number): number {
		if (elapsed <= this.#checkAfter || elapsed === 0) return 0;
		const tooSlow = (speed: number, least: number, unit: string): void => {
			if (least > 0 && speed < least) {
				throw new DbError("TOO_SLOW", `Query is executing too slow: ${speed} ${unit}/sec., minimum: ${least}`);
			}
		};
		tooSlow(rows / elapsed, this.#minRows, "rows");
		tooSlow(bytes / elapsed, this.#minBytes, "bytes");
		if (this.#seconds > 0 && this.#checkAfter > 0 && totalRows > 0 && rows > 0 && this.#overflow === "throw") {
			const estimate = elapsed * (totalRows / rows);
			const most = Math.floor(this.#seconds);
			if (estimate > most) {
				throw new DbError(
					"TOO_SLOW",
					`Estimated query execution time (${estimate} seconds) is too long. Maximum: ${most}. Estimated rows to process: ${totalRows}`,
				);
			}
		}
		const wait = (count: number, most: number): number => (most > 0 && count / elapsed >= most ? count / most - elapsed : 0);
		return Math.min(Math.max(wait(rows, this.#maxRows), wait(bytes, this.#maxBytes)), 1);
	}
}
