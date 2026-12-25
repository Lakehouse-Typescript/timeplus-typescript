import type { ErrorCodeName } from "../common/error-codes.ts";
import { DbError } from "../common/errors.ts";

/** An error that tells about another one. Proton cuts such a text where the stack trace of the other one would come, so that nothing can follow. */
export class RepeatedError extends DbError {
	constructor(code: ErrorCodeName, message: string, cause: DbError) {
		super(
			code,
			message + (cause instanceof RepeatedError ? `Code: ${cause.code}. DB::Exception: ${cause.message}` : `${cause.display()},`),
		);
	}

	override addMessage(_text: string): this {
		return this;
	}

	override copy(): this {
		return this;
	}
}
