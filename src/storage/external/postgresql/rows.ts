import type { Header } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import type { Lease } from "../../../connectors/pool.ts";
import type { CopiedRows, PostgresConnection } from "../../../connectors/postgresql/connection.ts";
import { PostgresError } from "../../../connectors/postgresql/errors.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import { type Next, Operator } from "../../../processors/operator.ts";
import { plainType, TextRows } from "../databases/values.ts";
import { type PostgresPool, postgresFailure } from "./pool.ts";
import { LineReader, postgresReader } from "./values.ts";

export interface PostgresSourceOptions {
	readonly header: Header;
	/** Without a semicolon at the end. */
	readonly query: string;
	/** Rows of a chunk. */
	readonly maxRows: number;
}

/** Runs a query at PostgreSQL. */
export class PostgresSource extends Operator {
	readonly name = "PostgreSQL";
	readonly #pool: Pick<PostgresPool, "take">;
	readonly #options: PostgresSourceOptions;
	readonly #collected: TextRows;
	readonly #lines = new LineReader();
	#lease: Lease<PostgresConnection> | undefined;
	#rows: CopiedRows | undefined;
	#isOver = false;

	constructor(pool: Pick<PostgresPool, "take">, options: PostgresSourceOptions) {
		super(options.header);
		this.#pool = pool;
		this.#options = options;
		const types = options.header.map(({ type }) => type);
		this.#collected = new TextRows(
			types,
			types.map((type) => postgresReader(plainType(type))),
		);
	}

	/** A connection that was lost while nobody used it does not matter. */
	async #start(): Promise<CopiedRows> {
		for (let isAgain = false; ; isAgain = true) {
			this.#lease = await this.#pool.take();
			try {
				return await this.#lease.connection.copyOut(`COPY (${this.#options.query}) TO STDOUT`);
			} catch (error) {
				if (isAgain || !(error instanceof PostgresError && error.isLost)) throw error;
				this.#lease.drop();
			}
		}
	}

	readonly #add = (index: number, bytes: Uint8Array | undefined, start: number, end: number): void => {
		if (index >= this.header.length) {
			throw new DbError("TOO_MANY_COLUMNS", `Row has too many columns: ${index + 1}, expected structure: ${this.header.length}`);
		}
		if (bytes) this.#collected.append(index, bytes, start, end);
		else this.#collected.appendNull(index);
	};

	next(): Next {
		return this.#isOver ? undefined : this.#next();
	}

	async #next(): Promise<Chunk | undefined> {
		const collected = this.#collected;
		try {
			this.#rows ??= await this.#start();
			while (collected.rows < this.#options.maxRows) {
				let line = this.#rows.next();
				if (line instanceof Promise) line = await line;
				if (!line) {
					this.#isOver = true;
					this.#lease!.release();
					break;
				}
				collected.next();
				this.#lines.read(line, this.#add);
			}
			return collected.take();
		} catch (error) {
			this.close();
			throw postgresFailure(error);
		}
	}

	override close(): void {
		const lease = this.#lease;
		if (!this.#isOver && lease) {
			// Without that the server would go on until it notices that nobody listens.
			lease.connection.cancel().catch(() => {});
			lease.release();
		}
		this.#isOver = true;
		super.close();
	}
}
