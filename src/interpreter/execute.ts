import type { Block, Header } from "../common/block.ts";
import { Chunk } from "../processors/chunk.ts";
import type { PlanRun } from "../processors/run.ts";
import type { SelectUnion, SettingChange, Statement } from "../parser/ast.ts";
import { stringToBytes } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import { formatSettingsFrom, getSerialization } from "../serialization/index.ts";
import { parseType } from "../types/index.ts";
import { valueToLiteral } from "./literal.ts";
import { parseStatement } from "../parser/index.ts";
import type { QueryContext } from "./context.ts";
import { interpretQuery } from "./query.ts";
import { applyWithGlobal, normalizeUnions, replaceQueryParameters, type ParseValue, separateIntersectExcept } from "./rewrite/index.ts";
import { startPlan } from "./run-query.ts";
import { applySettings } from "./setting-changes.ts";

/** What a statement gives back. */
export interface QueryResult {
	readonly statement: Statement;
	/** Columns of the rows; empty if the statement gives no rows. */
	readonly header: Header;
	/** Rows as they come. Whoever gets them must read to the end or close them. */
	readonly rows?: PlanRun | StaticRows;
	/** `FORMAT` of the statement. */
	readonly format?: string | undefined;
}

/** Rows that are there already, in the form of a running query. */
export class StaticRows implements AsyncIterable<Chunk> {
	readonly header: Header;
	readonly #chunks: readonly Chunk[];

	constructor(header: Header, chunks: readonly Chunk[]) {
		this.header = header;
		this.#chunks = chunks;
	}

	static of(block: Block): StaticRows {
		return new StaticRows(
			block.header.map(({ name, type }) => ({ name, type })),
			block.rows > 0
				? [
						new Chunk(
							block.columns.map(({ column }) => column),
							block.rows,
						),
					]
				: [],
		);
	}

	totals(): undefined {
		return undefined;
	}

	extremes(): undefined {
		return undefined;
	}

	get rowsBeforeLimit(): undefined {
		return undefined;
	}

	close(): void {}

	async *[Symbol.asyncIterator](): AsyncGenerator<Chunk, void> {
		yield* this.#chunks;
	}
}

/** Carries out one kind of statement. */
export type StatementRunner<Kind extends Statement["kind"] = Statement["kind"]> = (
	statement: Extract<Statement, { kind: Kind }>,
	context: QueryContext,
) => Promise<Omit<QueryResult, "statement">>;

const runners = new Map<Statement["kind"], StatementRunner>();

export function registerStatement<Kind extends Statement["kind"]>(kind: Kind, runner: StatementRunner<Kind>): void {
	runners.set(kind, runner as unknown as StatementRunner);
}

const settingsOfUnion = ({ queries }: SelectUnion): SettingChange[] | undefined => {
	const last = queries.at(-1);
	return last?.kind === "select" ? last.settings : undefined;
};

const parameterSettings = formatSettingsFrom(new Settings());

/** Reads the value of `{name:type}`. */
const parseParameter: ParseValue = (text, typeName) => {
	const type = parseType(typeName);
	const builder = type.builder(1);
	const reader = new ByteReader(stringToBytes(text));
	getSerialization(type).readText("escaped", reader, builder, parameterSettings);
	const value = valueToLiteral(builder.finish().get(0), type);
	if (!value) throw new DbError("BAD_QUERY_PARAMETER", `A query parameter cannot have the type ${typeName}`);
	return { value, length: reader.position };
};

/** Settings that a statement brings along are in force before anything else is done with it. Inner ones win. */
function applySettingsOf(statement: Statement, context: QueryContext): void {
	const { output } = statement as { output?: { settings?: SettingChange[] } };
	applySettings(output?.settings, context);
	switch (statement.kind) {
		case "union":
			applySettings(settingsOfUnion(statement), context);
			break;
		case "create":
			if (statement.select) applySettings(settingsOfUnion(statement.select), context);
			break;
		case "explain":
			applySettings(
				statement.settings?.filter(({ name }) => context.settings.has(name)),
				context,
			);
			if (statement.query) applySettingsOf(statement.query, context);
			break;
		case "insert":
			applySettings(statement.settings, context);
	}
}

/** Runs a statement that was parsed already. The tree is changed. */
export async function executeStatement(statement: Statement, context: QueryContext): Promise<QueryResult> {
	applySettingsOf(statement, context);
	const { settings } = context;
	if (context.parameters.size > 0) replaceQueryParameters(statement, context.parameters, parseParameter);
	if (settings.bool("enable_global_with_statement")) applyWithGlobal(statement);
	separateIntersectExcept(statement);
	normalizeUnions(statement, settings.string("union_default_mode"));
	const run = runners.get(statement.kind);
	if (!run) throw new DbError("NOT_IMPLEMENTED", `Statement ${statement.kind} is not supported`);
	const { output } = statement as { output?: { format?: string } };
	return { statement, format: output?.format, ...(await run(statement, context)) };
}

/** Runs a query given as a byte string. */
export async function executeQuery(sql: string, context: QueryContext): Promise<QueryResult> {
	context.text = sql;
	const { settings } = context;
	const statement = parseStatement(sql, {
		maxSize: context.internal ? 0 : settings.number("max_query_size"),
		maxDepth: settings.number("max_parser_depth"),
		allowSettingsAfterFormat: settings.bool("allow_settings_after_format_in_insert"),
		clickhouseCompatible: settings.bool("is_clickhouse_compatible"),
	});
	return executeStatement(statement, context);
}

registerStatement("union", async (query, context) => {
	const interpreter = await interpretQuery(query, context);
	const rows = await startPlan(await interpreter.plan(), context);
	return { header: rows.header, rows };
});
