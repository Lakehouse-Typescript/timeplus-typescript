import { ForeignError } from "../../../common/errors.ts";
import { BsonError } from "../../../connectors/mongodb/bson.ts";
import { MongoError } from "../../../connectors/mongodb/errors.ts";

/** What MongoDB or its connector has said, as an error of a query here. */
export class MongoFailure extends ForeignError {
	readonly #type: string;

	constructor(type: string, message: string, cause?: unknown) {
		super("STD_EXCEPTION", message, { cause });
		this.#type = type;
	}

	override display(): string {
		return `std::exception. Code: 1001, type: ${this.#type}, e.what() = ${this.message}`;
	}
}

/** `during` is the name of the error that Proton gives when the server fails. */
export function mongoFailure(error: unknown, during: "query_exception" | "bulk_write_exception"): unknown {
	if (error instanceof BsonError) return new MongoFailure("bsoncxx::v_noabi::exception", error.message, error);
	if (!(error instanceof MongoError)) return error;
	const { kind, message } = error;
	if (kind === "address") {
		return new MongoFailure("mongocxx::v_noabi::logic_error", `${message}: an invalid MongoDB URI was provided`, error);
	}
	if (kind === "client") return new MongoFailure("mongocxx::v_noabi::exception", message, error);
	return new MongoFailure(`mongocxx::v_noabi::${during}`, `${message}: generic server error`, error);
}
