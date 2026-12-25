import { DbError } from "../../../common/errors.ts";
import { errorCode, KafkaError } from "../../../connectors/kafka/errors.ts";

/** Which errors of Proton stand for those of Kafka. */

type CodeName = ConstructorParameters<typeof DbError>[0];

const codes: ReadonlyMap<number, CodeName> = new Map(
	(
		[
			["_UNKNOWN_TOPIC", "RESOURCE_NOT_FOUND"],
			["UNKNOWN_TOPIC_OR_PART", "RESOURCE_NOT_FOUND"],
			["_UNKNOWN_PARTITION", "RESOURCE_NOT_FOUND"],
			["_TIMED_OUT", "TIMEOUT_EXCEEDED"],
			["_TRANSPORT", "NETWORK_ERROR"],
			["_INVALID_ARG", "BAD_ARGUMENTS"],
			["MSG_SIZE_TOO_LARGE", "MSG_SIZE_TOO_LARGE"],
			["_QUEUE_FULL", "INTERNAL_INGEST_BUFFER_FULL"],
			["TOPIC_ALREADY_EXISTS", "RESOURCE_ALREADY_EXISTS"],
			["INVALID_REPLICATION_FACTOR", "INVALID_LOGSTORE_REPLICATION_FACTOR"],
		] as const
	).map(([name, code]) => [errorCode(name), code]),
);

export const codeOf = ({ code }: KafkaError): CodeName => codes.get(code) ?? "UNKNOWN_EXCEPTION";

/** Turns errors of the client into those of the engine. */
export async function translated<T>(work: Promise<T>, describe: (error: KafkaError) => string): Promise<T> {
	try {
		return await work;
	} catch (error) {
		if (!(error instanceof KafkaError)) throw error;
		throw new DbError(codeOf(error), describe(error), { cause: error });
	}
}
