import { concatColumns } from "../../../columns/index.ts";
import { Block, type Header } from "../../../common/block.ts";
import { NetError } from "../../../common/remote-errors.ts";
import type { Settings } from "../../../common/settings.ts";
import { sleep } from "../../../connectors/timing.ts";
import type { ClickHouseTypes } from "../../../formats/index.ts";
import { backQuoteIfNeeded } from "../../../parser/index.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import type { Traffic } from "../../activity.ts";
import type { Sink } from "../../table.ts";
import type { ClickHouseServer } from "./server.ts";

export interface ClickHouseSinkOptions {
	readonly header: Header;
	/** The table with its quotes. */
	readonly into: string;
	readonly types: ClickHouseTypes;
	readonly settings: Settings;
	readonly traffic: Traffic;
	readonly log: (level: "error" | "information", message: string) => void;
}

/** Milliseconds between tries to reach a server that has gone away. */
const pause = 2000;

/** Puts rows together to larger blocks, since every `INSERT` makes a part in ClickHouse. */
export class ClickHouseSink implements Sink {
	readonly header: Header;
	readonly #server: ClickHouseServer;
	readonly #options: ClickHouseSinkOptions;
	readonly #query: string;
	readonly #most: { readonly rows: number; readonly bytes: number; readonly wait: number; readonly patience: number };
	#held: Chunk[] = [];
	#rows = 0;
	#bytes = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** The last `INSERT`; the next one waits for it. */
	#last: Promise<void> = Promise.resolve();
	#hasInserted = false;
	#isOver = false;

	constructor(server: ClickHouseServer, options: ClickHouseSinkOptions) {
		const { header, into, settings } = options;
		this.header = header;
		this.#server = server;
		this.#options = options;
		this.#query = `INSERT INTO ${into} (${header.map(({ name }) => backQuoteIfNeeded(name)).join(", ")}) VALUES`;
		this.#most = {
			rows: settings.number("max_insert_block_size"),
			bytes: settings.number("max_insert_block_bytes"),
			wait: settings.number("insert_block_timeout_ms"),
			patience: settings.number("connection_pool_max_wait_ms"),
		};
	}

	async write(chunk: Chunk): Promise<void> {
		if (chunk.rows === 0) return;
		const { rows, bytes, wait } = this.#most;
		this.#held.push(chunk);
		this.#rows += chunk.rows;
		this.#bytes += chunk.byteSize;
		if ((rows > 0 && this.#rows >= rows) || (bytes > 0 && this.#bytes >= bytes)) await this.flush();
		else if (wait >= 0 && this.#timer === undefined) {
			// If this fails, the next call hears of it.
			this.#timer = setTimeout(() => void this.flush().catch(() => {}), wait);
		}
	}

	flush(): Promise<void> {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const held = this.#held;
		const rows = this.#rows;
		if (rows > 0) {
			this.#held = [];
			this.#rows = 0;
			this.#bytes = 0;
			const columns = this.header.map((column, i) => ({
				...column,
				column: concatColumns(held.map((chunk) => chunk.columns[i]!.full())),
			}));
			this.#last = this.#last.then(() => this.#insert(new Block(columns, rows)));
			this.#last.catch(() => {});
		}
		return this.#last;
	}

	async #insert(block: Block): Promise<void> {
		const { types, traffic, log } = this.#options;
		for (let isFirst = true; ; isFirst = false) {
			try {
				const lease = await this.#server.take(this.#most.patience);
				try {
					await lease.connection.insert(this.#query, block, types);
				} finally {
					lease.release();
				}
				break;
			} catch (error) {
				// A query that has run for a while waits for the server to come back.
				if (!(error instanceof NetError && error.codeName === "NETWORK_ERROR") || !this.#hasInserted || this.#isOver) throw error;
				if (isFirst) log("error", `Connection lost: ${error.message}`);
				await sleep(pause);
			}
		}
		this.#hasInserted = true;
		traffic.writtenRows += block.rows;
		traffic.writtenBytes += block.columns.reduce((sum, { column }) => sum + column.byteSize(), 0);
	}

	finish(): Promise<void> {
		return this.flush();
	}

	abort(): void {
		this.#isOver = true;
		clearTimeout(this.#timer);
		this.#held = [];
		this.#rows = 0;
	}
}
