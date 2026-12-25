import type { ErrorCodeName } from "../../common/error-codes.ts";

/** What to do when the query of a materialized view has failed. */

/** Errors that come from the data, so that the same rows would fail again. */
const poison: ReadonlySet<string> = new Set<ErrorCodeName>([
	"CANNOT_PARSE_TEXT",
	"CANNOT_PARSE_DATE",
	"CANNOT_PARSE_DATETIME",
	"CANNOT_PARSE_NUMBER",
	"CANNOT_PARSE_UUID",
	"CANNOT_PARSE_BOOL",
	"CANNOT_PARSE_IPV4",
	"CANNOT_PARSE_IPV6",
	"CANNOT_PARSE_YAML",
	"CANNOT_PARSE_ELF",
	"CANNOT_PARSE_DWARF",
	"CANNOT_PARSE_CAPN_PROTO_SCHEMA",
	"CANNOT_PARSE_ALL_VALUE_FROM_TAB_SEPARATED_INPUT",
	"CANNOT_PARSE_ESCAPE_SEQUENCE",
	"CANNOT_PARSE_QUOTED_STRING",
	"CANNOT_PARSE_INPUT_ASSERTION_FAILED",
	"CANNOT_PARSE_PROTOBUF_SCHEMA",
	"CANNOT_PARSE_DOMAIN_VALUE_FROM_STRING",
	"CANNOT_PARSE_VALUE",
	"CANNOT_READ_ARRAY_FROM_TEXT",
	"CANNOT_CONVERT_CHARSET",
]);

/** Errors that go away by themselves, or when somebody mends something outside. */
const passing: ReadonlySet<string> = new Set<ErrorCodeName>([
	"PIPELINE_FINISHED_EARLY",
	"INGEST_TIMEOUT",
	"SOCKET_TIMEOUT",
	"NETWORK_ERROR",
	"CANNOT_CONNECT_SERVER",
]);

export const isPoison = (codeName: string): boolean => poison.has(codeName);
export const isPassing = (codeName: string): boolean => passing.has(codeName);
/** Trying again cannot help. */
export const isPermanent = (codeName: string): boolean =>
	codeName === "RECOVER_CHECKPOINT_FAILED" || codeName === "SEQUENCE_COMPACTED_AWAY";

const FIRST_WAIT = 5000;
export const LONGEST_WAIT = 90_000;

/** Milliseconds to wait before the query is started again, after it has failed `times` times before. */
export function backoff(times: number): number {
	const jitter = 1 + (Math.random() * 2 - 1) * 0.3;
	return Math.min(FIRST_WAIT * 2 ** Math.min(times, 20), LONGEST_WAIT) * jitter;
}
