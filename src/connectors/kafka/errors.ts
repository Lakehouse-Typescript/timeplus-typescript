import { kafkaErrors } from "./errors-list.ts";

const known = new Map(kafkaErrors.map(([code, name, text]) => [code, { name, text }]));
const codes = new Map(kafkaErrors.map(([code, name]) => [name, code]));

/** Something that a broker or the client itself says is wrong, with the numbers of librdkafka. */
export class KafkaError extends Error {
	readonly code: number;

	/** `detail` says more than the text that goes with the code. */
	constructor(code: number | string, detail?: string, options?: { cause?: unknown }) {
		const number = typeof code === "number" ? code : codes.get(code)!;
		super(detail ?? errorText(number), options);
		this.name = "KafkaError";
		this.code = number;
	}

	get codeName(): string {
		return known.get(this.code)?.name ?? `ERR_${this.code}?`;
	}
}

export const errorCode = (name: string): number => codes.get(name)!;
export const errorText = (code: number): string => known.get(code)?.text ?? `Err-${code}?`;
/** As logs and messages name it. */
export const errorName = (code: number): string => `RD_KAFKA_RESP_ERR_${known.get(code)?.name ?? code}`;

/** The one that is asked is not the right one any more: look for the new one and ask again. */
export const staleErrors: ReadonlySet<number> = new Set(
	[
		"UNKNOWN_TOPIC_OR_PART",
		"LEADER_NOT_AVAILABLE",
		"NOT_LEADER_FOR_PARTITION",
		"BROKER_NOT_AVAILABLE",
		"REPLICA_NOT_AVAILABLE",
		"KAFKA_STORAGE_ERROR",
		"OFFSET_NOT_AVAILABLE",
		"FENCED_LEADER_EPOCH",
		"UNKNOWN_LEADER_EPOCH",
		"UNKNOWN_TOPIC_ID",
	].map(errorCode),
);

/** It may well work if it is tried again. */
export const passingErrors: ReadonlySet<number> = new Set([
	...staleErrors,
	...[
		"REQUEST_TIMED_OUT",
		"NETWORK_EXCEPTION",
		"COORDINATOR_LOAD_IN_PROGRESS",
		"COORDINATOR_NOT_AVAILABLE",
		"NOT_COORDINATOR",
		"NOT_ENOUGH_REPLICAS",
		"NOT_ENOUGH_REPLICAS_AFTER_APPEND",
		"THROTTLING_QUOTA_EXCEEDED",
		"_TRANSPORT",
		"_TIMED_OUT",
	].map(errorCode),
]);
