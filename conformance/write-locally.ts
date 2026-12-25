/** Writes blocks in a format with our own code. */
import type { Block, Header } from "../src/common/block.ts";
import { decodeUtf8 } from "../src/common/bstr.ts";
import { ByteReader } from "../src/common/bytes.ts";
import { toDbError } from "../src/common/errors.ts";
import { Settings } from "../src/common/settings.ts";
import { createOutput, formatSettingsFrom, NativeReader } from "../src/formats/index.ts";
import { services } from "./local-services.ts";

export interface Written {
	readonly blocks: readonly Block[];
	readonly header: Header;
	readonly totals?: Block | undefined;
	readonly extremes?: Block | undefined;
	readonly rowsBeforeLimit?: number | undefined;
}

export function blocksFrom(native: Uint8Array): Block[] {
	const reader = new NativeReader();
	const input = new ByteReader(native);
	const blocks: Block[] = [];
	for (let block = reader.read(input); block; block = reader.read(input)) blocks.push(block);
	return blocks;
}

/** Gives the output or the error. What was read is taken from the statistics in the answer of Proton. */
export function writeLocally(
	name: string,
	{ blocks, header, totals, extremes, rowsBeforeLimit }: Written,
	settings: Readonly<Record<string, string>>,
	theirs: string,
): string {
	const changed = new Settings();
	changed.services = services;
	// The defaults of the HTTP interface.
	for (const [key, value] of Object.entries({ is_clickhouse_compatible: "1", ...settings })) changed.set(key, value);
	const found = (pattern: RegExp): string | undefined =>
		pattern
			.exec(theirs)
			?.slice(1)
			.find((group) => group !== undefined);
	try {
		const format = createOutput(name, header, formatSettingsFrom(changed));
		let rows = 0;
		for (const block of blocks) {
			format.write(block);
			rows += block.rows;
		}
		const fallback = name === "Template" ? rows : 0;
		format.addProgress({
			readRows: Number(found(/"rows_read": (\d+)|<rows_read>(\d+)/) ?? fallback),
			readBytes: Number(found(/"bytes_read": (\d+)|<bytes_read>(\d+)/) ?? fallback * 8),
		});
		if (totals) format.totals(totals);
		if (extremes) format.extremes(extremes);
		if (rowsBeforeLimit !== undefined) format.setRowsBeforeLimit(rowsBeforeLimit);
		format.finish();
		return format.output.toString();
	} catch (error) {
		return decodeUtf8(toDbError(error).display());
	}
}

/** What differs from run to run. */
const masks: [RegExp, string][] = [
	[/"elapsed": [\d.e-]+/, '"elapsed": 0'],
	[/<elapsed>[\d.e-]+/, "<elapsed>0"],
	[/'tmp\w+\.proto'/, "'tmp.proto'"],
	[/"_id":"tp-[0-9a-f-]+"/g, '"_id":"tp"'],
	[/ \(version [^)]*\)\s*$/, ""],
	[/DB::Exception: /, ""],
	[/: While executing \w+\. \(\w+\)$/, ""],
	[/\.? \([A-Z_]+\)$/, ""],
];
export const masked = (text: string): string => masks.reduce((result, [pattern, value]) => result.replace(pattern, value), text);
