import type { ErrorCodeName } from "../../common/error-codes.ts";
import { DbError } from "../../common/errors.ts";
import type { DictionaryArguments } from "../dictionary.ts";

/** An error in the definition of a dictionary, which has no name yet but the one that it is loaded under. */
export function layoutError(code: ErrorCodeName, { table: { id }, config }: DictionaryArguments, message: string): DbError {
	return new DbError(code, `${id.uuid ?? config.name}: ${message}`);
}

/** Only one layout has ranges. */
export function refuseRange(args: DictionaryArguments): void {
	if (!args.config.structure.range) return;
	const message = "elements .structure.range_min and .structure.range_max should be defined only for a dictionary of layout 'range_hashed'";
	throw layoutError("BAD_ARGUMENTS", args, message);
}

/** Number of parts that keys are spread over. */
export function readShards(args: DictionaryArguments): number {
	const { layoutOptions } = args.config;
	const shards = layoutOptions.number("shards", 1);
	if (shards < 1 || shards > 128) throw layoutError("BAD_ARGUMENTS", args, "SHARDS parameter should be within [1, 128]");
	if (layoutOptions.number("shard_load_queue_backlog", 10000) <= 0) {
		throw layoutError("BAD_ARGUMENTS", args, "SHARD_LOAD_QUEUE_BACKLOG parameter should be greater then zero");
	}
	if (args.source.hasUpdateField && shards > 1) {
		throw layoutError("BAD_ARGUMENTS", args, "SHARDS parameter does not supports for updatable source (UPDATE_FIELD)");
	}
	return shards;
}
