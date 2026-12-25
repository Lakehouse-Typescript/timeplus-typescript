import type { Header } from "../../../common/block.ts";
import type { Lease } from "../../../connectors/pool.ts";
import type { CopyTarget, PostgresConnection } from "../../../connectors/postgresql/connection.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import type { Sink } from "../../table.ts";
import { quoteName } from "./columns.ts";
import { type PostgresPool, postgresFailure } from "./pool.ts";
import { LineWriter, valueText } from "./values.ts";

export interface PostgresSinkOptions {
	readonly header: Header;
	/** The table with its quotes. */
	readonly into: string;
	/** Comes behind the values, such as `ON CONFLICT …`. */
	readonly onConflict: string;
	/** Rows of a query that does not end can be seen at once. */
	readonly streaming: boolean;
}

/** Bytes of lines that are sent at once. */
const partSize = 65_536;
/** Rows of a prepared statement that are sent at once. */
const batchSize = 1000;
const statement = "insert_rows";

/** Writes the rows of a query within one transaction. */
export class PostgresSink implements Sink {
	readonly header: Header;
	readonly #pool: PostgresPool;
	readonly #options: PostgresSinkOptions;
	readonly #lines: LineWriter;
	#lease: Lease<PostgresConnection> | undefined;
	#copy: CopyTarget | undefined;

	constructor(pool: PostgresPool, options: PostgresSinkOptions) {
		this.header = options.header;
		this.#pool = pool;
		this.#options = options;
		this.#lines = new LineWriter(options.header.map(({ type }) => type));
	}

	async #begin(): Promise<PostgresConnection> {
		if (this.#lease) return this.#lease.connection;
		this.#lease = await this.#pool.take();
		const { connection } = this.#lease;
		const { into, onConflict } = this.#options;
		const names = this.header.map(({ name }) => quoteName(name)).join(", ");
		await connection.execute("BEGIN");
		if (onConflict === "") this.#copy = await connection.copyIn(`COPY ${into} (${names}) FROM STDIN`);
		else {
			const values = this.header.map((_, i) => `$${i + 1}`).join(", ");
			await connection.prepare(statement, `INSERT INTO ${into} (${names}) VALUES (${values}) ${onConflict}`);
		}
		return connection;
	}

	async write(chunk: Chunk): Promise<void> {
		if (chunk.rows === 0) return;
		try {
			const connection = await this.#begin();
			const columns = chunk.columns.map((column) => column.full());
			if (this.#copy) await this.#copyRows(this.#copy, columns, chunk.rows);
			else {
				const { header } = this;
				for (let start = 0; start < chunk.rows; start += batchSize) {
					const rows = Array.from({ length: Math.min(batchSize, chunk.rows - start) }, (_, i) =>
						header.map(({ type }, column) => valueText(type, columns[column]!, start + i)),
					);
					await connection.runPrepared(statement, rows);
				}
			}
		} catch (error) {
			throw postgresFailure(error);
		}
		if (this.#options.streaming) await this.flush();
	}

	async #copyRows(copy: CopyTarget, columns: Chunk["columns"], rows: number): Promise<void> {
		const { output } = this.#lines;
		for (let row = 0; row < rows; row++) {
			this.#lines.write(columns, row);
			if (output.length >= partSize || row === rows - 1) {
				await copy.write(output.view());
				output.clear();
			}
		}
	}

	/** The rows that have come can be seen from now on. */
	async flush(): Promise<void> {
		const lease = this.#lease;
		if (!lease) return;
		try {
			await this.#copy?.finish().catch((error) => {
				throw postgresFailure(error, "Failure during '[END COPY]': ");
			});
			if (!this.#copy) await lease.connection.execute(`DEALLOCATE ${statement}`);
			await lease.connection.execute("COMMIT");
		} catch (error) {
			this.abort();
			throw postgresFailure(error);
		}
		this.#lease = undefined;
		this.#copy = undefined;
		lease.release();
	}

	finish(): Promise<void> {
		return this.flush();
	}

	/** The end of the connection ends the transaction. */
	abort(): void {
		this.#lease?.drop();
		this.#lease = undefined;
	}
}
