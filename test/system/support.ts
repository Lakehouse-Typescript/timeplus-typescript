import { Block } from "../../src/common/block.ts";
import { bytesToString } from "../../src/common/bstr.ts";
import { DbError } from "../../src/common/errors.ts";
import { type EngineOptions, LocalEngine } from "../../src/engine.ts";
import { createOutput, formatSettingsFrom } from "../../src/formats/index.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";

/** An engine of its own for a test, with one session. */
export class TestClient {
	readonly engine: LocalEngine;
	readonly #session: Session;

	constructor(options?: EngineOptions) {
		this.engine = new LocalEngine(options);
		this.#session = new Session(this.engine, "proton");
	}

	/** Runs statements one after the other. Gives the rows of the last one, or its error, as `TabSeparated`. */
	async run(...statements: readonly string[]): Promise<string> {
		let result = "";
		for (const sql of statements) result = await this.#run(sql);
		return result;
	}

	async #run(sql: string, queryId?: string): Promise<string> {
		const context = new QueryContext(this.#session, queryId === undefined ? {} : { queryId });
		try {
			const { header, rows, format = "TabSeparated" } = await executeQuery(sql, context);
			if (!rows) return "";
			const output = createOutput(format, header, formatSettingsFrom(context.settings));
			for await (const chunk of rows) {
				const columns = header.map(({ name, type }, i) => ({ name, type, column: chunk.columns[i]! }));
				output.write(new Block(columns, chunk.rows));
			}
			output.finish();
			return bytesToString(output.take()).trimEnd();
		} catch (error) {
			if (error instanceof DbError) return error.display();
			throw error;
		}
	}

	/** Like {@link run}, for one statement whose id matters. */
	runAs(queryId: string, sql: string): Promise<string> {
		return this.#run(sql, queryId);
	}
}
