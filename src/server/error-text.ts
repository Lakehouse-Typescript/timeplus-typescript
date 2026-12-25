import { type DbError, ForeignError, isTextError } from "../common/errors.ts";
import { maskText } from "../common/masks.ts";
import { NetError } from "../common/remote-errors.ts";
import { VERSION } from "../common/version.ts";

/** True for the answer of another server over HTTP that tells of a failure, also if it comes up again for another query. */
const isOfHttp = ({ codeName, message }: DbError): boolean =>
	(codeName === "RECEIVED_ERROR_FROM_REMOTE_IO_SERVER" || codeName === "RECEIVED_ERROR_TOO_MANY_REQUESTS") &&
	message.includes("Received error from remote server ");

/** The class of an error, as Proton tells it to clients. */
export function errorClass(error: DbError): string {
	if (error instanceof NetError) return "DB::NetException";
	if (isOfHttp(error)) return "DB::HTTPException";
	return error.place !== undefined || isTextError(error) ? "DB::ParsingException" : "DB::Exception";
}

/** The message of an error without its number and name. */
export function errorMessage(error: DbError): string {
	if (error instanceof ForeignError) return maskText(error.message).replace(/^.*?displayText\(\) = /, "");
	return maskText(error.message) + (error.place ?? "");
}

/** The text of an error in answers over HTTP. */
export function errorText(error: DbError): string {
	if (error instanceof ForeignError) return `${maskText(error.display())} (version ${VERSION})`;
	const text = errorMessage(error);
	const stop = /[.!?]$/.test(text) ? "" : ".";
	return `Code: ${error.code}. ${errorClass(error)}: ${text}${stop} (${error.codeName}) (version ${VERSION})`;
}
