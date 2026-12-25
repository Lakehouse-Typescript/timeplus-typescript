/** Runs queries in the engine of this project, and gives the bytes that a client would get. */
import { encodeUtf8 } from "../src/common/bstr.ts";
import { Block, type Header } from "../src/common/block.ts";
import { Settings } from "../src/common/settings.ts";
import { LocalEngine } from "../src/engine.ts";
import { createOutput, formatSettingsFrom } from "../src/formats/index.ts";
import { QueryContext, Session } from "../src/interpreter/context.ts";
import { executeQuery } from "../src/interpreter/execute.ts";
import type { Chunk } from "../src/processors/chunk.ts";

let session: Session | undefined;

const blockOf = (header: Header, { columns, rows }: Chunk): Block =>
	new Block(
		header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
		rows,
	);

/** `sql` is a byte string. */
export async function runLocally(sql: string, format: string, settings: Readonly<Record<string, string>> = {}): Promise<Uint8Array> {
	session ??= new Session(new LocalEngine(), "proton");
	const context = new QueryContext(session, { settings: session.settings.clone() });
	for (const [name, value] of Object.entries(settings)) context.settings.set(name, encodeUtf8(value));
	const { header, rows, format: own } = await executeQuery(sql, context);
	if (!rows) return new Uint8Array();
	const output = createOutput(own ?? format, header, formatSettingsFrom(context.settings ?? new Settings()));
	for await (const chunk of rows) output.write(blockOf(header, chunk));
	const [totals, extremes] = [rows.totals(), rows.extremes()];
	if (totals) output.totals(blockOf(header, totals));
	if (extremes) output.extremes(blockOf(header, extremes));
	if (rows.rowsBeforeLimit !== undefined) output.setRowsBeforeLimit(rows.rowsBeforeLimit);
	output.finish();
	return output.take();
}
