import { type DbError, isTextError, SystemError } from "../common/errors.ts";

/** The class of an error, as Proton tells it to clients. */
export function errorClass(error: DbError): string {
	return error.place !== undefined || isTextError(error) ? "DB::ParsingException" : "DB::Exception";
}

/** The message of an error without its number and name. */
export function errorMessage(error: DbError): string {
	if (error instanceof SystemError) return error.message.replace(/^.*?displayText\(\) = /, "");
	return error.message + (error.place ?? "");
}
