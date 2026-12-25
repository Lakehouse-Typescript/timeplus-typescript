import type { Block, Header } from "../../../common/block.ts";
import type { ClickHouseConnection } from "../../../connectors/clickhouse/connection.ts";
import type { Lease } from "../../../connectors/pool.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { Chunk } from "../../../processors/chunk.ts";
import { type Next, Operator } from "../../../processors/operator.ts";
import type { Traffic } from "../../activity.ts";
import { type ClickHouseServer, fitted } from "./server.ts";

export interface ClickHouseSourceOptions {
	readonly header: Header;
	readonly query: string;
	readonly context: QueryContext;
	readonly traffic: Traffic;
}

/** Runs a query at ClickHouse. */
export class ClickHouseSource extends Operator {
	readonly name = "ClickHouseSource";
	readonly #server: ClickHouseServer;
	readonly #options: ClickHouseSourceOptions;
	#lease: Lease<ClickHouseConnection> | undefined;
	#blocks: AsyncGenerator<Block, void> | undefined;
	#isOver = false;

	constructor(server: ClickHouseServer, options: ClickHouseSourceOptions) {
		super(options.header);
		this.#server = server;
		this.#options = options;
	}

	next(): Next {
		return this.#isOver ? undefined : this.#next();
	}

	async #next(): Promise<Chunk | undefined> {
		const { context, query, traffic } = this.#options;
		if (!this.#blocks) {
			const lease = await this.#server.take(context.settings.number("connection_pool_max_wait_ms"));
			if (this.#isOver) {
				lease.release();
				return undefined;
			}
			this.#lease = lease;
			this.#blocks = lease.connection.query(query);
		}
		for (;;) {
			const { value: block } = await this.#blocks.next();
			if (!block) {
				this.#isOver = true;
				this.#lease!.release();
				return undefined;
			}
			if (block.rows === 0) continue;
			const { columns } = fitted(block, this.header, context);
			const chunk = new Chunk(
				columns.map(({ column }) => column),
				block.rows,
			);
			traffic.readRows += chunk.rows;
			traffic.readBytes += chunk.byteSize;
			return chunk;
		}
	}

	override close(): void {
		if (!this.#isOver && this.#lease) {
			const lease = this.#lease;
			void lease.connection.cancel().then(() => lease.drop());
		}
		this.#isOver = true;
		super.close();
	}
}
