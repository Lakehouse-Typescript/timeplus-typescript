import { Block, type Header } from "../../common/block.ts";
import { randomUuid } from "../../common/uuid.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { Chunk } from "../../processors/chunk.ts";
import type { Sink } from "../table.ts";
import { blockIdOf } from "./dedup-log.ts";
import { splitByPartition, writeNewPart } from "./insert.ts";
import type { DataPart } from "./part.ts";
import { PartName } from "./part-name.ts";
import type { PartStore } from "./part-store.ts";
import type { PartSchema } from "./schema.ts";

interface WrittenPart {
	readonly part: DataPart;
	/** What the client calls this block, if it wants the same block to count only once. */
	readonly token: string;
}

let temporaryNumber = 0;

/** Writes the rows of an `INSERT` as new parts, one for each partition of each block. */
export class InsertSink implements Sink {
	readonly header: Header;
	readonly #store: PartStore;
	readonly #schema: PartSchema;
	readonly #context: QueryContext;
	readonly #added: (parts: readonly DataPart[]) => void;
	#waiting: WrittenPart[] = [];
	#blocks = 0;

	/** `added` hears of parts once they can be read. */
	constructor(store: PartStore, context: QueryContext, added: (parts: readonly DataPart[]) => void) {
		this.#store = store;
		this.#schema = store.schema;
		this.#context = context;
		this.#added = added;
		this.header = store.physicalHeader;
	}

	write({ columns, rows }: Chunk): void {
		if (rows === 0) return;
		const { settings } = this.#context;
		const store = this.#store;
		const schema = this.#schema;
		const block = new Block(
			this.header.map(({ name, type }, i) => ({ name, type, column: columns[i]!.full() })),
			rows,
		);
		const token = settings.string("insert_deduplication_token");
		const written: WrittenPart[] = [];
		for (const partitioned of splitByPartition(block, schema, settings.number("max_partitions_per_insert_block"))) {
			const part = writeNewPart(partitioned, {
				files: store.files,
				folder: store.folder,
				schema,
				context: this.#context,
				rules: store.rules,
				blockNumber: ++temporaryNumber,
				dateColumn: store.dateColumn,
				uuid: schema.settings.bool("assign_part_uuids") ? randomUuid() : undefined,
			});
			if (!part) continue;
			store.temporary.add(part.path.slice(part.path.lastIndexOf("/") + 1));
			written.push({ part, token: token ? `${token}_${this.#blocks++}` : "" });
		}
		this.#commit();
		this.#waiting = written;
	}

	#commit(): void {
		const store = this.#store;
		const added: DataPart[] = [];
		for (const { part, token } of this.#waiting) {
			const block = store.nextBlock();
			part.name = new PartName(part.name.partition, block, block, 0, 0, part.name.days);
			const known = store.deduplication.isOn ? store.deduplication.add(blockIdOf(part, token), part.name) : undefined;
			if (known) {
				store.log("information", `Block already exists as part ${known}; ignoring it`);
				store.discard(part);
				continue;
			}
			store.commit(part);
			added.push(part);
		}
		this.#waiting = [];
		if (added.length > 0) this.#added(added);
	}

	finish(): void {
		this.#commit();
	}

	abort(): void {
		for (const { part } of this.#waiting) this.#store.discard(part);
		this.#waiting = [];
	}
}
