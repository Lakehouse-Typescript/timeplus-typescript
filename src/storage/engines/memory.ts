import type { Column } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { columnsOf } from "../../interpreter/table-reading.ts";
import type { AlterCommand, SettingChange } from "../../parser/ast.ts";
import { Chunk } from "../../processors/chunk.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { resolveSubcolumn } from "../../types/subcolumns.ts";
import { readFromStorage } from "../rows-table.ts";
import { EngineSettings } from "../storage-settings.ts";
import { type ReadRequest, type Sink, Table, type TableChange, type TableFeatures, type TableId, type TableMetadata } from "../table.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { registerTableEngine } from "./registry.ts";

const defaults = { compress: 0, min_rows_to_keep: 0, max_rows_to_keep: 0, min_bytes_to_keep: 0, max_bytes_to_keep: 0 };

function readSettings(changes?: readonly SettingChange[]): EngineSettings<keyof typeof defaults> {
	const settings = new EngineSettings(defaults, "Memory", changes);
	for (const unit of ["bytes", "rows"] as const) {
		const [least, most] = [settings.get(`min_${unit}_to_keep`), settings.get(`max_${unit}_to_keep`)];
		if (least <= most) continue;
		throw new DbError(
			"SETTING_CONSTRAINT_VIOLATION",
			`Setting \`min_${unit}_to_keep\` cannot be higher than the \`max_${unit}_to_keep\`. \`min_${unit}_to_keep\`: ${least}, \`max_${unit}_to_keep\`: ${most}`,
		);
	}
	return settings;
}

const bytesOf = (block: Block): number => block.columns.reduce((sum, { column }) => sum + column.byteSize(), 0);

const alterable = new Set<AlterCommand["kind"]>([
	"add_column",
	"modify_column",
	"drop_column",
	"comment_column",
	"modify_comment",
	"rename_column",
	"modify_setting",
]);

/** Keeps rows in memory, in the blocks in which they came. */
export class MemoryTable extends Table {
	readonly engine = "Memory";
	#settings: ReturnType<typeof readSettings>;
	/** Never changed, so that a query that has begun sees what was there at that time. */
	#blocks: readonly Block[] = [];
	#rows = 0;
	#bytes = 0;

	constructor(id: TableId, metadata: TableMetadata) {
		super(id, metadata);
		this.#settings = readSettings(metadata.settings);
	}

	override get features(): TableFeatures {
		return { subcolumns: true, trivialCount: true, insertBlocks: "small" };
	}

	override read({ columns }: ReadRequest): PlanStep {
		const header = columnsOf(this, columns);
		const chunks = this.#blocks.map((block) => new Chunk(this.#take(block, header), block.rows));
		return readFromStorage(this.engine, header, chunks);
	}

	/** Columns that were added after the rows came have the values of their type. */
	#take(block: Block, header: Header): Column[] {
		return header.map(({ name, type }) => {
			const own = block.find(name);
			if (own) return own.column;
			const found = resolveSubcolumn({ get: (whole) => block.find(whole) }, name);
			return found ? found.part.extract(found.column.column) : type.defaults(block.rows);
		});
	}

	override write(): Sink {
		const header = this.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
		const added: Block[] = [];
		return {
			header,
			write: ({ columns, rows }) => {
				added.push(
					new Block(
						header.map((column, i) => ({ ...column, column: columns[i]!.full() })),
						rows,
					),
				);
			},
			finish: () => this.#keep([...this.#blocks, ...added], added.length),
			abort: () => {},
		};
	}

	/** Forgets the oldest blocks if there are too many rows. The last `safe` ones stay in any case. */
	#keep(blocks: readonly Block[], safe: number): void {
		let rows = blocks.reduce((sum, block) => sum + block.rows, 0);
		let bytes = blocks.reduce((sum, block) => sum + bytesOf(block), 0);
		const [mostRows, mostBytes] = [this.#settings.get("max_rows_to_keep"), this.#settings.get("max_bytes_to_keep")];
		let start = 0;
		while (start < blocks.length - safe && ((mostRows && rows > mostRows) || (mostBytes && bytes > mostBytes))) {
			const oldest = blocks[start]!;
			const size = bytesOf(oldest);
			if (bytes - size < this.#settings.get("min_bytes_to_keep") || rows - oldest.rows < this.#settings.get("min_rows_to_keep")) break;
			rows -= oldest.rows;
			bytes -= size;
			start++;
		}
		this.#blocks = blocks.slice(start);
		this.#rows = rows;
		this.#bytes = bytes;
	}

	override totalRows(): number {
		return this.#rows;
	}

	override totalBytes(): number {
		return this.#bytes;
	}

	override truncate(): void {
		this.#keep([], 0);
	}

	override drop(): void {
		this.#keep([], 0);
	}

	override checkAlter(commands: readonly AlterCommand[]): void {
		const command = commands.find(({ kind }) => !alterable.has(kind));
		if (!command) return;
		throw new DbError("NOT_IMPLEMENTED", `Alter of type '${command.kind.toUpperCase()}' is not supported by storage Memory`);
	}

	override async alter(change: TableChange, context: QueryContext): Promise<void> {
		const settings = readSettings(change.metadata.settings);
		await super.alter(change, context);
		this.#settings = settings;
		this.#keep(this.#blocks, 0);
	}
}

registerTableEngine("Memory", {
	features: { settings: true, parallelInsert: true },
	create({ id, args, storage, ...rest }) {
		if (args.length > 0) {
			const message = `Engine Memory doesn't support any arguments (${args.length} given)`;
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", message);
		}
		return new MemoryTable(id, plainMetadata({ storage, ...rest }));
	},
});
