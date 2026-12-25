import type { Block, Header } from "../common/block.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { Chunk } from "../processors/chunk.ts";
import { ColumnsDescription } from "../storage/columns.ts";
import { MemoryTable } from "../storage/engines/memory.ts";
import { metadataOf } from "../storage/rows-table.ts";
import type { Table } from "../storage/table.ts";

/** Tables that come along with a query and go away with it. */
export class ExternalTables {
	readonly #context: QueryContext;
	/** Tables of the session with the same names, which are hidden meanwhile. */
	readonly #hidden = new Map<string, Table | undefined>();

	constructor(context: QueryContext) {
		this.#context = context;
	}

	add(name: string, header: Header): Table {
		const { temporaryTables } = this.#context.session;
		if (this.#hidden.has(name)) return temporaryTables.get(name)!;
		this.#hidden.set(name, temporaryTables.get(name));
		const table = new MemoryTable({ database: "", name }, metadataOf(ColumnsDescription.of(header)));
		temporaryTables.set(name, table);
		return table;
	}

	/** Adds rows to a table, which is made if it is not there. */
	async write(name: string, block: Block): Promise<void> {
		const table = this.add(name, block.header);
		const sink = await table.write(
			this.#context,
			block.columns.map((column) => column.name),
			{},
		);
		await sink.write(
			new Chunk(
				block.columns.map(({ column }) => column),
				block.rows,
			),
		);
		await sink.finish();
	}

	/** Takes the tables away again. */
	clear(): void {
		const { temporaryTables } = this.#context.session;
		for (const [name, table] of this.#hidden) {
			if (table) temporaryTables.set(name, table);
			else temporaryTables.delete(name);
		}
		this.#hidden.clear();
	}
}
