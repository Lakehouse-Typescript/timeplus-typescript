import { decodeUtf8 } from "../common/bstr.ts";
import type { ErrorCodeName } from "../common/error-codes.ts";
import { DbError, toDbError } from "../common/errors.ts";

/** What a statement throws that fails. */
export class TimeplusError extends Error {
	override readonly name = "TimeplusError";
	/** The number that Proton gives the error, such as 60. */
	readonly code: number;
	/** The name of that number, such as `UNKNOWN_STREAM`. */
	readonly codeName: ErrorCodeName;

	constructor(error: DbError) {
		super(decodeUtf8(error.message + (error.place ?? "")), { cause: error });
		this.code = error.code;
		this.codeName = error.codeName;
	}
}

/** Runs something and throws its errors in the form in which users of the library get them. */
export async function withPublicErrors<Result>(run: () => Promise<Result>, signal?: AbortSignal): Promise<Result> {
	try {
		signal?.throwIfAborted();
		return await run();
	} catch (error) {
		throw publicError(error, signal);
	}
}

export function publicError(error: unknown, signal?: AbortSignal): unknown {
	if (signal?.aborted) return signal.reason;
	if (error instanceof TimeplusError) return error;
	if (error instanceof DbError) return new TimeplusError(error);
	// Errors in code that the user has given pass as they are, and so do ours, with their stack. In Firefox a full stack is an InternalError.
	const isLimit = error instanceof RangeError || (error instanceof Error && error.name === "InternalError");
	return isLimit ? new TimeplusError(toDbError(error)) : error;
}
