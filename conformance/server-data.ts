/** Rows of a running Proton as columns, to feed operators with and to compare their results. */
import type { Column } from "../src/columns/index.ts";
import type { Header } from "../src/common/block.ts";
import { ByteReader, ByteWriter } from "../src/common/bytes.ts";
import { Settings } from "../src/common/settings.ts";
import { formatSettingsFrom, getSerialization } from "../src/serialization/index.ts";
import { parseType } from "../src/types/index.ts";
import { reference } from "./reference.ts";

const format = formatSettingsFrom(new Settings());

/** One thread, and no hints about sizes from earlier runs: both change the order of rows. */
export const steady = { max_threads: "1", collect_hash_table_stats_during_aggregation: "0" };

export interface ServerRows {
	readonly header: Header;
	readonly columns: readonly Column[];
	readonly rows: number;
}

export async function load(sql: string, settings: Record<string, string> = {}): Promise<ServerRows> {
	const { bytes, code, text } = await reference(sql, "RowBinaryWithNamesAndTypes", { ...steady, ...settings });
	if (code !== 0) throw new Error(`${text.trim()}\n${sql}`);
	const input = new ByteReader(bytes);
	const count = input.varUInt();
	const names = Array.from({ length: count }, () => input.string());
	const header = names.map((name) => ({ name, type: parseType(input.string()) }));
	const builders = header.map(({ type }) => type.builder());
	const readers = header.map(({ type }) => getSerialization(type));
	while (!input.atEnd) for (let i = 0; i < count; i++) readers[i]!.readBinary(input, builders[i]!, format);
	const columns = builders.map((builder) => builder.finish());
	return { header, columns, rows: columns[0]?.size ?? 0 };
}

/** Rows as lines of text. */
export function lines(header: Header, columns: readonly Column[], rows: number): string[] {
	const full = columns.map((column) => column.full());
	const writers = header.map(({ type }) => getSerialization(type));
	const result: string[] = [];
	for (let row = 0; row < rows; row++) {
		const output = new ByteWriter();
		for (let i = 0; i < full.length; i++) {
			if (i > 0) output.u8(9);
			writers[i]!.writeText("escaped", full[i]!, row, output, format);
		}
		result.push(new TextDecoder().decode(output.view()));
	}
	return result;
}
