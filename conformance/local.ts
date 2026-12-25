/** Runs queries in the engine of this project, and gives the bytes that a client would get. */

import { tmpdir } from "node:os";
import { AccessControl } from "../src/access/access-control.ts";
import { Block, type Header } from "../src/common/block.ts";
import { encodeUtf8 } from "../src/common/bstr.ts";
import { Settings } from "../src/common/settings.ts";
import { type EngineOptions, LocalEngine } from "../src/engine.ts";
import { createOutput, formatSettingsFrom } from "../src/formats/index.ts";
import { QueryContext, Session } from "../src/interpreter/context.ts";
import { executeQuery } from "../src/interpreter/execute.ts";
import type { Chunk } from "../src/processors/chunk.ts";
import { embeddedConfig } from "../src/server/config/embedded.ts";
import { loadConfig } from "../src/server/config/load.ts";
import { Configuration } from "../src/server/config/node.ts";
import { DiskFiles } from "../src/storage/disk-files.ts";

/** The ports of Proton's own configuration, which nobody listens on here. */
const facts = { ports: new Map(Object.entries({ "tcp.port": 8463, "http.port": 3218, "table_tcp.port": 7587, "table_http.port": 8123 })) };

/** An engine with the users, rights and profiles of Proton's own configuration. */
export function engineWithUsers(options: Omit<EngineOptions, "access"> = {}): LocalEngine {
	const config = new Configuration(loadConfig("config.xml", embeddedConfig));
	return new LocalEngine({ facts, ...options, access: new AccessControl({ config }) });
}

let session: Session | undefined;

const blockOf = (header: Header, { columns, rows }: Chunk): Block =>
	new Block(
		header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
		rows,
	);

/** `sql` is a byte string. With `DISK=1` a query may write temporary files. */
export async function runLocally(sql: string, format: string, settings: Readonly<Record<string, string>> = {}): Promise<Uint8Array> {
	if (!session) {
		const engine = engineWithUsers(process.env.DISK ? { temporary: { files: new DiskFiles(tmpdir()) } } : {});
		session = new Session(engine, "proton");
		engine.access!.enter(session);
	}
	return runInSession(session, sql, format, settings);
}

export async function runInSession(
	session: Session,
	sql: string,
	format: string,
	settings: Readonly<Record<string, string>> = {},
): Promise<Uint8Array> {
	const context = new QueryContext(session, { settings: session.settings.clone() });
	context.settings.change(Object.entries(settings).map(([name, value]) => [name, encodeUtf8(value)] as const));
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
