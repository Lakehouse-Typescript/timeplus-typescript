import type { Column } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { ActionsDag, CompiledActions } from "../../interpreter/actions.ts";
import { castFunction } from "../../interpreter/cast.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { executeQuery, type QueryResult } from "../../interpreter/execute.ts";
import { type DataType, DateTimeType, types } from "../../types/index.ts";
import { type QueryBuilder, quotedTexts } from "../query-builder.ts";
import type { DictionaryStructure } from "../structure.ts";
import { type Blocks, DictionarySource, keyedHeader, type Loading } from "./source.ts";

/** Runs a query. The columns of its result become those of the header, by position; without one they stay as they are. */
export type RunQuery = (query: string, header?: Header) => Loading;

/** Runs queries in this engine. Each gets a context of its own. */
export function runHere(newContext: () => QueryContext | Promise<QueryContext>): RunQuery {
	return async (query, header) => {
		const context = await newContext();
		const result = await executeQuery(query, context);
		const { header: given } = result;
		const actions =
			header && new CompiledActions(ActionsDag.converting(context, given, header, "position", castFunction(), types.string), given);
		return convertedRows(result, actions);
	};
}

async function* convertedRows({ header, rows }: QueryResult, actions: CompiledActions | undefined): Blocks {
	if (!rows) return;
	const names = actions?.header ?? header;
	try {
		for await (const { columns, rows: count } of rows) {
			if (count === 0) continue;
			const converted: readonly Column[] = actions ? actions.run(columns, count).columns : columns;
			yield new Block(
				names.map(({ name, type }, i) => ({ name, type, column: converted[i]!.full() })),
				count,
			);
		}
	} finally {
		rows.close();
	}
}

/** The one value that a query gives, as text. */
async function singleValue(blocks: Blocks): Promise<string> {
	let found: { column: Column; type: DataType } | undefined;
	for await (const { columns, rows } of blocks) {
		if (rows === 0) continue;
		if (columns.length > 1) {
			throw new DbError("TOO_MANY_COLUMNS", `Expected single column in resultset, got ${columns.length}`);
		}
		if (found || rows > 1) {
			throw new DbError("TOO_MANY_ROWS", `Expected single row in resultset, got at least ${found ? 2 : rows}`);
		}
		found = columns[0]!;
	}
	if (!found) throw new DbError("RECEIVED_EMPTY_DATA", "Empty response");
	return quotedTexts(found.column, found.type)(0);
}

/** `YYYY-MM-DD hh:mm:ss` */
export function timeText(milliseconds: number, timeZone: string): string {
	const type = new DateTimeType(timeZone);
	return quotedTexts(type.columnOf([Math.floor(milliseconds / 1000)]), type)(0).slice(1, -1);
}

export interface QuerySourceOptions {
	readonly description: string;
	readonly structure: DictionaryStructure;
	readonly builder: QueryBuilder;
	readonly run: RunQuery;
	/** A query whose result changes if there is something new. */
	readonly invalidateQuery: string;
	/** A column with the time of the last change of a row; empty if rows have none. */
	readonly updateField: string;
	/** Seconds that a row may come late. */
	readonly updateLag: number;
	/** The one that the server writes times in. */
	readonly timeZone: string;
	/** Comes after the name of the table when single keys are looked up. */
	readonly suffix?: string;
	/** Ends connections. */
	readonly close?: (() => void) | undefined;
}

/** A database that is asked with SQL. */
export class QueryDictionarySource extends DictionarySource {
	readonly description: string;
	readonly #options: QuerySourceOptions;
	/** Milliseconds since 1970, or 0 before the first time. */
	#updateTime = 0;
	#lastAnswer = "";

	constructor(options: QuerySourceOptions) {
		super();
		this.description = options.description;
		this.#options = options;
	}

	override clone(): QueryDictionarySource {
		const copy = new QueryDictionarySource(this.#options);
		copy.#updateTime = this.#updateTime;
		copy.#lastAnswer = this.#lastAnswer;
		return copy;
	}

	loadAll(): Loading {
		const { run, builder, structure } = this.#options;
		return run(builder.loadAll(), structure.sourceHeader);
	}

	override loadUpdated(): Loading {
		const { run, builder, structure, updateField, updateLag, timeZone } = this.#options;
		const since = this.#updateTime;
		this.#updateTime = Date.now();
		if (since === 0) return run(builder.loadAll(), structure.sourceHeader);
		return run(builder.loadUpdated(updateField, timeText(since - updateLag * 1000, timeZone)), structure.sourceHeader);
	}

	override loadKeys(keys: readonly Column[]): Loading {
		const { run, builder, structure, suffix } = this.#options;
		return run(structure.id ? builder.loadIds(keys[0]!) : builder.loadKeys(keys, suffix), keyedHeader(structure));
	}

	override get canLoadKeys(): boolean {
		return true;
	}

	override get hasUpdateField(): boolean {
		return this.#options.updateField !== "";
	}

	override async isModified(): Promise<boolean> {
		const { invalidateQuery, run } = this.#options;
		if (!invalidateQuery) return true;
		const answer = await singleValue(await run(invalidateQuery));
		if (answer === this.#lastAnswer) return false;
		this.#lastAnswer = answer;
		return true;
	}

	override close(): void {
		this.#options.close?.();
	}
}
