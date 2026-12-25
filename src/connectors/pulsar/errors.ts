/** What became of an operation, in the words of the client libraries of Pulsar. */
export type PulsarResult =
	| "Retryable"
	| "UnknownError"
	| "TimeOut"
	| "LookupError"
	| "ConnectError"
	| "ReadError"
	| "AuthenticationError"
	| "AuthorizationError"
	| "BrokerMetadataError"
	| "BrokerPersistenceError"
	| "ConsumerBusy"
	| "NotConnected"
	| "AlreadyClosed"
	| "InvalidTopicName"
	| "ChecksumError"
	| "TooManyLookupRequestException"
	| "ProducerBlockedQuotaExceededError"
	| "ProducerBlockedQuotaExceededException"
	| "MessageTooBig"
	| "TopicNotFound"
	| "SubscriptionNotFound"
	| "ConsumerNotFound"
	| "UnsupportedVersionError"
	| "TopicTerminated"
	| "ProducerBusy"
	| "IncompatibleSchema"
	| "ResultConsumerAssignError"
	| "ResultTransactionCoordinatorNotFoundError"
	| "ResultInvalidTxnStatusError"
	| "ResultNotAllowedError"
	| "ResultTransactionConflict"
	| "ResultTransactionNotFound"
	| "ResultProducerFenced"
	| "ResultDisconnected";

/** Errors of brokers by their numbers. */
const serverResults: readonly PulsarResult[] = [
	"UnknownError",
	"BrokerMetadataError",
	"BrokerPersistenceError",
	"AuthenticationError",
	"AuthorizationError",
	"ConsumerBusy",
	"Retryable",
	"ProducerBlockedQuotaExceededError",
	"ProducerBlockedQuotaExceededException",
	"ChecksumError",
	"UnsupportedVersionError",
	"TopicNotFound",
	"SubscriptionNotFound",
	"ConsumerNotFound",
	"TooManyLookupRequestException",
	"TopicTerminated",
	"ProducerBusy",
	"InvalidTopicName",
	"IncompatibleSchema",
	"ResultConsumerAssignError",
	"ResultTransactionCoordinatorNotFoundError",
	"ResultInvalidTxnStatusError",
	"ResultNotAllowedError",
	"ResultTransactionConflict",
	"ResultTransactionNotFound",
	"ResultProducerFenced",
];

/** Trying again does not help. */
const final: ReadonlySet<PulsarResult> = new Set([
	"ConnectError",
	"TimeOut",
	"AuthenticationError",
	"AuthorizationError",
	"IncompatibleSchema",
	"InvalidTopicName",
	"TopicNotFound",
	"ResultNotAllowedError",
	"ChecksumError",
	"ResultConsumerAssignError",
	"ProducerBusy",
	"ConsumerBusy",
	"LookupError",
	"TooManyLookupRequestException",
	"ProducerBlockedQuotaExceededException",
	"ProducerBlockedQuotaExceededError",
]);

export class PulsarError extends Error {
	readonly result: PulsarResult;

	constructor(result: PulsarResult, message: string = result, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "PulsarError";
		this.result = result;
	}

	get isPassing(): boolean {
		return !final.has(this.result);
	}
}

/** What a broker says. */
export function serverError(code = 0, message = ""): PulsarError {
	const result = serverResults[code] ?? "UnknownError";
	return new PulsarError(
		result === "Retryable" && message.includes("the broker do not have test listener") ? "ConnectError" : result,
		message,
	);
}
