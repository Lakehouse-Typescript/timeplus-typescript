import { Block } from "../common/block.ts";
import { toDbError } from "../common/errors.ts";
import { createOutput } from "../formats/index.ts";
import type { OutputFormat } from "../formats/output-format.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { QueryResult } from "../interpreter/execute.ts";
import type { Chunk } from "../processors/chunk.ts";
import { formatSettingsFrom } from "../serialization/index.ts";

/** The format that writes the rows of a result. */
export function outputOf(result: QueryResult, context: QueryContext, defaultFormat: string): { name: string; output: OutputFormat } {
	const name = result.format ?? defaultFormat;
	return { name, output: createOutput(name, result.header, formatSettingsFrom(context.settings)) };
}

/** Writes the rows of a result in a format. `send` gets the bytes as they come, and nothing more is read before it is done with them. */
export async function writeRows(
	{ header, rows }: QueryResult,
	context: QueryContext,
	output: OutputFormat,
	send: (bytes: Uint8Array) => Promise<void> | void,
): Promise<void> {
	if (!rows) return;
	const blockOf = ({ columns, rows: count }: Chunk): Block =>
		new Block(
			header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
			count,
		);
	const write = (step: () => void): void => {
		try {
			step();
		} catch (error) {
			throw output.processor === "" ? error : toDbError(error).addMessage(`While executing ${output.processor}`);
		}
	};
	const passOn = async (): Promise<void> => {
		output.flush();
		const bytes = output.take();
		if (bytes.length > 0) await send(bytes);
	};
	let isSilent = true;
	if ("sources" in rows && rows.sources.length > 0) {
		// The client of a query that does not end hears of it before there is a row.
		rows.follow({
			idle: async () => {
				if (!isSilent) return;
				isSilent = false;
				write(() => output.start());
				await passOn();
			},
		});
	}
	try {
		for await (const chunk of rows) {
			if (chunk.rows === 0) continue;
			isSilent = false;
			write(() => output.write(blockOf(chunk)));
			await passOn();
		}
	} finally {
		rows.close();
	}
	const [totals, extremes] = [rows.totals(), rows.extremes()];
	if (totals) output.totals(blockOf(totals));
	if (extremes) output.extremes(blockOf(extremes));
	if (rows.rowsBeforeLimit !== undefined) output.setRowsBeforeLimit(rows.rowsBeforeLimit);
	const { readRows, readBytes, totalRowsToRead, writtenRows, writtenBytes } = context.progress;
	output.addProgress({ readRows, readBytes, totalRowsToRead, writtenRows, writtenBytes });
	write(() => output.finish());
	const bytes = output.take();
	if (bytes.length > 0) await send(bytes);
}
