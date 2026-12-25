import { Block, type Header } from "../../../common/block.ts";
import type { MySqlConnection } from "../../../connectors/mysql/connection.ts";
import type { Lease } from "../../../connectors/pool.ts";
import { createOutput } from "../../../formats/index.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import type { FormatSettings } from "../../../serialization/index.ts";
import type { Sink } from "../../table.ts";
import { execute } from "./rows.ts";

export interface MySqlSinkOptions {
	readonly header: Header;
	/** The table with its quotes. */
	readonly into: string;
	readonly replaces: boolean;
	readonly onDuplicate: string;
	/** Rows of a statement. */
	readonly maxRows: number;
	readonly settings: FormatSettings;
}

export const backQuoteForMySql = (name: string): string => `\`${name.replaceAll("`", "``")}\``;

/** Writes each chunk within a transaction. */
export class MySqlSink implements Sink {
	readonly header: Header;
	readonly #lease: Lease<MySqlConnection>;
	readonly #options: MySqlSinkOptions;
	readonly #start: string;

	constructor(lease: Lease<MySqlConnection>, options: MySqlSinkOptions) {
		const { header, into, replaces } = options;
		this.header = header;
		this.#lease = lease;
		this.#options = options;
		const names = header.map(({ name }) => backQuoteForMySql(name)).join(", ");
		this.#start = `${replaces ? "REPLACE" : "INSERT"} INTO ${into} (${names}) VALUES `;
	}

	#statement(chunk: Chunk): string {
		const { settings, onDuplicate } = this.#options;
		const output = createOutput("Values", this.header, settings);
		output.write(
			new Block(
				this.header.map((column, i) => ({ ...column, column: chunk.columns[i]! })),
				chunk.rows,
			),
		);
		return `${this.#start}${output.output.toString()}${onDuplicate && ` ON DUPLICATE KEY ${onDuplicate}`};`;
	}

	async write(chunk: Chunk): Promise<void> {
		const { connection } = this.#lease;
		const { maxRows } = this.#options;
		if (chunk.rows === 0) return;
		await execute(connection, "START TRANSACTION");
		try {
			for (let start = 0; start < chunk.rows; start += maxRows) {
				await execute(connection, this.#statement(chunk.slice(start, Math.min(chunk.rows, start + maxRows))));
			}
			await execute(connection, "COMMIT");
		} catch (error) {
			await connection.execute("ROLLBACK").catch(() => connection.close());
			throw error;
		}
	}

	finish(): void {
		this.#lease.release();
	}

	abort(): void {
		this.#lease.release();
	}
}
