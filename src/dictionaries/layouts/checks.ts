import type { ErrorCodeName } from "../../common/error-codes.ts";
import { DbError } from "../../common/errors.ts";
import type { DictionaryArguments } from "../dictionary.ts";

/** An error in the definition of a dictionary, which has no name yet but the one that it is loaded under. */
export function layoutError(code: ErrorCodeName, { table: { id }, config }: DictionaryArguments, message: string): DbError {
	return new DbError(code, `${id.uuid ?? config.name}: ${message}`);
}

/**
 * Throws if the key is not of the kind that the layout is for, which can happen with definitions in files. `what` is the layout as the
 * message has it.
 */
export function checkKind({ config: { layout, structure } }: DictionaryArguments, what?: string): void {
	const isComplex = layout.startsWith("complex_key_");
	if (isComplex === (structure.id === undefined)) return;
	const place = what ? `${isComplex ? "complex" : "simple"} key ${what} dictionary` : `dictionary of layout '${layout}'`;
	throw new DbError("UNSUPPORTED_METHOD", `'${isComplex ? "id" : "key"}' is not supported for ${place}`);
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
