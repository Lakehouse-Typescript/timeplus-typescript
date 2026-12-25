import { DbError } from "../common/errors.ts";
import { formatReadableDecimalSize } from "../common/readable.ts";
import type { Engine, QueryContext } from "../interpreter/context.ts";
import { backQuoteIfNeeded } from "../parser/index.ts";
import type { TableId } from "./table.ts";

/** The settings of the server that say how many bytes something may have to be dropped with one statement. The first one that is set counts. */
const limits = {
	stream: ["max_stream_size_to_drop", "max_table_size_to_drop"],
	partition: ["max_partition_size_to_drop"],
} as const;

function limitOf(what: keyof typeof limits, { serverSettings }: Engine): number {
	const name = limits[what].find((name) => serverSettings?.has(name));
	return name === undefined ? 50_000_000_000 : Number(serverSettings!.get(name));
}

/** Throws if something is so large that it takes more than one statement to remove it. */
export function checkDropSize({ database, name }: TableId, bytes: number, what: keyof typeof limits, context: QueryContext): void {
	const { engine } = context;
	const limit = limitOf(what, engine);
	// For partitions the setting of a single query does not count.
	const { settings } = what === "partition" ? engine : context;
	if (limit === 0 || bytes <= limit || settings.bool("force_drop_big_stream")) return;
	const { files } = engine;
	const flag = "flags/force_drop_table";
	const isForced = files.exists(flag);
	if (isForced) {
		try {
			files.remove(flag);
			return;
		} catch (error) {
			engine.log("error", "Drop stream check", `Can't remove force file to enable stream or partition drop: ${String(error)}`);
		}
	}
	const table = `${backQuoteIfNeeded(database)}.${backQuoteIfNeeded(name)}`;
	const file = `${files.root ?? ""}/${flag}`;
	throw new DbError(
		"STREAM_SIZE_EXCEEDS_MAX_DROP_SIZE_LIMIT",
		`Stream or Partition in ${table} was not dropped.
Reason:
1. Size (${formatReadableDecimalSize(bytes)}) is greater than max_[stream/partition]_size_to_drop (${formatReadableDecimalSize(limit)})
2. File '${file}' intended to force DROP ${isForced ? "exists but not writeable (could not be removed)" : "doesn't exist"}
3. Setting 'force_drop_big_stream' is not set
How to fix this, choose one of the following options:
1. Increase (or set to zero) max_[stream/partition]_size_to_drop in server config
2. Create force-drop file ${file} and make sure that proton has write permission for it.
3. Add the per-statement setting to the query, for example:
   DROP STREAM IF EXISTS ${table} SETTINGS force_drop_big_stream = true;
Force-drop file example:
sudo touch '${file}' && sudo chmod 666 '${file}'`,
	);
}
