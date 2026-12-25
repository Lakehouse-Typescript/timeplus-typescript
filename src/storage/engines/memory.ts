import type { Column } from "../../columns/index.ts";
import { Block, type NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { castColumn } from "../../interpreter/cast.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { columnsOf } from "../../interpreter/table-reading.ts";
import type { AlterCommand, SettingChange } from "../../parser/ast.ts";
import { Chunk } from "../../processors/chunk.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { resolveSubcolumn } from "../../types/subcolumns.ts";
import { readWithSources } from "../rows-table.ts";
import { EngineSettings } from "../storage-settings.ts";
import {
	type MutationCommand,
	type ReadRequest,
	type Sink,
	Table,
	type TableChange,
	type TableFeatures,
	type TableId,
	type TableMetadata,
} from "../table.ts";
import { mutateBlocks } from "./memory-mutation.ts";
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
	"clear_column",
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
		return { subcolumns: true, trivialCount: true, insertBlocks: "small", mutations: true, settings: true, evenReading: true };
	}

	override read(request: ReadRequest): PlanStep {
		const { columns, context } = request;
		const header = columnsOf(this, columns);
		const chunks = this.#blocks.map(
			(block) =>
				new Chunk(
					header.map((column) => this.#take(block, column, context)),
					block.rows,
				),
		);
		return readWithSources(this, request, header, chunks, { processor: "Memory", streams: chunks.length });
	}

	/** A column that came after the rows has the default value of its type. One that got another type since then is converted. */
	#take(block: Block, { name, type }: NameAndType, context: QueryContext): Column {
		const own = block.find(name);
		const found = own ? undefined : resolveSubcolumn({ get: (whole) => block.find(whole) }, name);
		if (found) return castColumn(found.part.extract(found.column.column), found.part.type, type, context);
		if (!own) return type.defaults(block.rows);
		return own.type.equals(type) ? own.column : castColumn(own.column, own.type, type, context);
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

	override async mutate(commands: readonly MutationCommand[], context: QueryContext): Promise<void> {
		this.#keep(await mutateBlocks(this, this.#blocks, commands, context), Number.POSITIVE_INFINITY);
	}

	override checkAlter(commands: readonly AlterCommand[]): void {
		this.allowOnly(commands, ({ kind }) => alterable.has(kind));
		for (const { name } of commands.flatMap((command) => (command.kind === "modify_setting" ? command.settings : []))) {
			if (!Object.hasOwn(defaults, name)) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
		}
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
