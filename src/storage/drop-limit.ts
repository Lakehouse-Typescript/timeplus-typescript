import { DbError } from "../common/errors.ts";
import { formatReadableDecimalSize } from "../common/readable.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { backQuoteIfNeeded } from "../parser/index.ts";
import type { TableId } from "./table.ts";

/** Tables and partitions with more bytes than this are not dropped by mistake. */
const mostBytes = 50_000_000_000;

/** Throws if something is so large that it takes more than one statement to remove it. */
export function checkDropSize({ database, name }: TableId, bytes: number, { settings, engine }: QueryContext): void {
	if (bytes <= mostBytes || settings.bool("force_drop_big_stream")) return;
	const { files } = engine;
	const flag = "flags/force_drop_table";
	if (files.exists(flag)) {
		files.remove(flag);
		return;
	}
	const table = `${backQuoteIfNeeded(database)}.${backQuoteIfNeeded(name)}`;
	const file = `${files.root ?? ""}/${flag}`;
	throw new DbError(
		"STREAM_SIZE_EXCEEDS_MAX_DROP_SIZE_LIMIT",
		`Stream or Partition in ${table} was not dropped.
Reason:
1. Size (${formatReadableDecimalSize(bytes)}) is greater than max_[stream/partition]_size_to_drop (${formatReadableDecimalSize(mostBytes)})
2. File '${file}' intended to force DROP doesn't exist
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
