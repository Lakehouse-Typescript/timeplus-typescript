import { Block } from "../common/block.ts";
import { toDbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { createOutput } from "../formats/index.ts";
import type { OutputFormat } from "../formats/output-format.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { QueryResult } from "../interpreter/execute.ts";
import type { Chunk } from "../processors/chunk.ts";
import { formatSettingsFrom } from "../serialization/index.ts";

/** What Proton calls the steps that write formats, for its errors. */
const steps: readonly (readonly [format: RegExp, step: string])[] = [
	[/^(TSV|TabSeparated|LineAsString)/, "TabSeparatedRowOutputFormat"],
	[/^CSV/, "CSVRowOutputFormat"],
	[/^CustomSeparated/, "CustomSeparatedRowOutputFormat"],
	[/^RowBinary/, "BinaryRowOutputFormat"],
	[/^JSONCompact(Strings)?EachRow/, "JSONCompactEachRowRowOutputFormat"],
	[/^JSON(Strings)?$/, "JSONRowOutputFormat"],
	[/^JSONCompact(Strings)?$/, "JSONCompactRowOutputFormat"],
	[/^JSONObjectEachRow$/, "JSONObjectEachRowRowOutputFormat"],
	[/^(Pretty)?(JSON|NDJSON)/, "JSONEachRowRowOutputFormat"],
	[/^(Open|Elastic)Search$/, "OpenSearchRowOutputFormat"],
	[/^TSKV$/, "TSKVRowOutputFormat"],
	[/^Values$/, "ValuesRowOutputFormat"],
	[/^Vertical$/, "VerticalRowOutputFormat"],
	[/^Markdown$/, "MarkdownRowOutputFormat"],
	[/^XML$/, "XMLRowOutputFormat"],
	[/^PrettyCompact/, "PrettyCompactBlockOutputFormat"],
	[/^PrettySpace/, "PrettySpaceBlockOutputFormat"],
	[/^Pretty/, "PrettyBlockOutputFormat"],
];

/** The formats that Proton writes with one thread only. */
const stepsOfOneThread: Readonly<Record<string, string>> = {
	JSONEachRowWithProgress: "JSONEachRowRowOutputFormat",
	JSONStringsEachRowWithProgress: "JSONEachRowRowOutputFormat",
	JSONColumns: "JSONColumnsBlockOutputFormat",
	JSONCompactColumns: "JSONCompactColumnsBlockOutputFormat",
	JSONColumnsWithMetadata: "JSONCompactColumnsBlockOutputFormat",
	ODBCDriver2: "ODBCDriver2BlockOutputFormat",
	PostgreSQLWire: "PostgreSQLOutputFormat",
	PrettyCompactMonoBlock: "PrettyCompactBlockOutputFormat",
	RawBLOB: "RawBLOBRowOutputFormat",
	Template: "TemplateBlockOutputFormat",
};

/** What an error calls the step that writes a format, or undefined if it says nothing of it. */
function stepOf(format: string, output: OutputFormat, settings: Settings): string | undefined {
	const alone = output.processor || stepsOfOneThread[format];
	if (alone) return alone;
	const step = steps.find(([pattern]) => pattern.test(format))?.[1];
	const hasThreads = settings.bool("output_format_parallel_formatting") && !settings.bool("output_format_json_array_of_rows");
	return step && hasThreads ? "ParallelFormattingOutputFormat" : step;
}

interface ResultFormat {
	readonly name: string;
	readonly output: OutputFormat;
	/** What errors of the format say about where they come from. */
	readonly step: string | undefined;
}

/** The format that writes the rows of a result. */
export function formatOf(result: QueryResult, { settings, root }: QueryContext, defaultFormat: string): ResultFormat {
	const name = result.format ?? defaultFormat;
	root.record?.useFormat(name);
	try {
		const output = createOutput(name, result.header, formatSettingsFrom(settings));
		return { name, output, step: stepOf(name, output, settings) };
	} catch (error) {
		result.rows?.close(error);
		throw error;
	}
}

/** Writes the rows of a result in a format. `send` gets the bytes as they come, and nothing more is read before it is done with them. */
export async function writeRows(
	{ header, rows }: QueryResult,
	context: QueryContext,
	{ output, step }: Omit<ResultFormat, "name">,
	send: (bytes: Uint8Array) => Promise<void> | void,
): Promise<void> {
	if (!rows) return;
	const blockOf = ({ columns, rows: count }: Chunk): Block =>
		new Block(
			header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
			count,
		);
	const write = (action: () => void): void => {
		try {
			action();
		} catch (error) {
			throw step ? toDbError(error).addMessage(`While executing ${step}`) : error;
		}
	};
	const passOn = async (): Promise<void> => {
		output.flush();
		const bytes = output.take();
		if (bytes.length > 0) await send(bytes);
	};
	if ("sources" in rows && rows.sources.length > 0) {
		// The client of a query that does not end hears of it before there is a row. In Native it gets an empty block each time.
		rows.follow({
			idle: async () => {
				write(() => output.start());
				await passOn();
			},
		});
	}
	try {
		for await (const chunk of rows) {
			if (chunk.rows === 0) continue;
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
