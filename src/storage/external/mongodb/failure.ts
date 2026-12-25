import { BsonError } from "../../../connectors/mongodb/bson.ts";
import { MongoError } from "../../../connectors/mongodb/errors.ts";
import { libraryError } from "../../../formats/arrow/errors.ts";

/**
 * What MongoDB or its connector has said, as an error of a query here.
 * `during` is the name of the error that Proton gives when the server fails.
 */
export function mongoFailure(error: unknown, during: "query_exception" | "bulk_write_exception"): unknown {
	if (error instanceof BsonError) return libraryError("bsoncxx::v_noabi::exception", error.message);
	if (!(error instanceof MongoError)) return error;
	const { kind, message } = error;
	if (kind === "address") return libraryError("mongocxx::v_noabi::logic_error", `${message}: an invalid MongoDB URI was provided`);
	if (kind === "client") return libraryError("mongocxx::v_noabi::exception", message);
	return libraryError(`mongocxx::v_noabi::${during}`, `${message}: generic server error`);
}
