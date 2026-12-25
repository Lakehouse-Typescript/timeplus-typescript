import { type Column, type ColumnArray, concatColumns } from "../columns/index.ts";
import { Block, type Header, type NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { sameOffsets } from "../functions/arrays/support.ts";
import { whenReady } from "../functions/not-ready.ts";
import type { Expression, InsertQuery } from "../parser/ast.ts";
import { cloneNode, columnName } from "../parser/index.ts";
import { Chunk } from "../processors/chunk.ts";
import { DefaultsFiller } from "../storage/defaults.ts";
import type { Sink, Table } from "../storage/table.ts";
import { castColumn } from "./cast.ts";
import type { QueryContext } from "./context.ts";
import { expandColumnList } from "./rewrite/index.ts";
import { nameWithUuid } from "./statements/common.ts";

/** The part of writing into a table that is the same for all tables. */

const plain = ({ name, type }: NameAndType): NameAndType => ({ name, type });

/** Names in a list of columns, in which there can be `*` and the like. */
export function columnNames(table: Table, columns: readonly Expression[]): string[] {
	const { ordinary, materialized, aliases } = table.metadata.columns;
	const list = columns.map(cloneNode);
	expandColumnList(list, {
		table: { database: table.id.database, table: table.id.name, alias: "" },
		columns: ordinary.map(plain),
		hidden: [...materialized, ...aliases, ...table.virtuals].map(plain),
		alias: [],
		materialized: [],
	});
	return list.map(columnName);
}

/** Columns that an `INSERT` into a table gives values for. */
export function insertedColumns(table: Table, columns: InsertQuery["columns"], context: QueryContext): NameAndType[] {
	const known = table.metadata.columns;
	if (!columns) {
		// Streams number their rows themselves.
		return known.ordinary.filter(({ name }) => !table.features.streaming || name !== "_tp_sn").map(plain);
	}
	const found = new Map<string, NameAndType>();
	for (const name of columnNames(table, columns)) {
		const column = known.get(name);
		if (!column || column.defaultKind === "alias" || column.defaultKind === "ephemeral") {
			throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `No such column ${name} in stream ${nameWithUuid(table.id)}`);
		}
		if (column.defaultKind === "materialized" && !context.settings.bool("insert_allow_materialized_columns")) {
			throw new DbError("ILLEGAL_COLUMN", `Cannot insert column ${name}, because it is MATERIALIZED column.`);
		}
		if (found.has(name)) throw new DbError("DUPLICATE_COLUMN", `Column ${name} specified more than once`);
		found.set(name, plain(column));
	}
	return [...found.values()];
}

/** Columns `a.x` and `a.y` with arrays are the parts of one list, so that their arrays must have the same sizes. */
function checkNestedSizes(header: Header, columns: readonly Column[]): void {
	const first = new Map<string, number>();
	for (const [i, { name }] of header.entries()) {
		const column = columns[i]!.full();
		const dot = name.indexOf(".");
		if (column.kind !== "array" || dot <= 0 || dot === name.length - 1) continue;
		const list = name.slice(0, dot);
		const other = first.get(list);
		if (other === undefined) {
			first.set(list, i);
			continue;
		}
		if (sameOffsets((columns[other]!.full() as ColumnArray).offsets, (column as ColumnArray).offsets)) continue;
		throw new DbError(
			"SIZES_OF_ARRAYS_DOESNT_MATCH",
			`Elements '${header[other]!.name}' and '${name}' of Nested data structure '${list}' (array columns) have different array sizes.`,
		);
	}
}

/** Milliseconds that rows of a query without an end wait for others to come. */
const PATIENCE = 1000;

/** Puts blocks together until they are large enough. Rows keep their order. */
export class Squasher {
	readonly #rows: number;
	readonly #bytes: number;
	#chunks: Chunk[] = [];
	#heldRows = 0;
	#heldBytes = 0;
	/** When the first of the held rows came. */
	#since = 0;

	/** Blocks are large enough with this many rows or bytes, where 0 means that the number does not matter. */
	constructor(rows: number, bytes: number) {
		this.#rows = rows;
		this.#bytes = bytes;
	}

	#isEnough(rows: number, bytes: number): boolean {
		return (this.#rows === 0 && this.#bytes === 0) || (this.#rows > 0 && rows >= this.#rows) || (this.#bytes > 0 && bytes >= this.#bytes);
	}

	/** Gives rows that are to be written now. */
	add(chunk: Chunk): Chunk | undefined {
		const { rows, byteSize } = chunk;
		const isEnough = this.#isEnough(rows, byteSize);
		if (isEnough && this.#chunks.length === 0) return chunk;
		const ready = isEnough || this.#isEnough(this.#heldRows, this.#heldBytes) ? this.take() : undefined;
		if (this.#chunks.length === 0) this.#since = Date.now();
		this.#chunks.push(chunk);
		this.#heldRows += rows;
		this.#heldBytes += byteSize;
		return ready ?? (this.#isEnough(this.#heldRows, this.#heldBytes) ? this.take() : undefined);
	}

	/** Gives what is held back if that has waited for long. */
	takeOld(): Chunk | undefined {
		return this.#chunks.length > 0 && Date.now() - this.#since >= PATIENCE ? this.take() : undefined;
	}

	/** Gives what is held back. */
	take(): Chunk | undefined {
		const chunks = this.#chunks;
		const [first] = chunks;
		if (!first) return undefined;
		const rows = this.#heldRows;
		this.#chunks = [];
		this.#heldRows = 0;
		this.#heldBytes = 0;
		if (chunks.length === 1) return first;
		return new Chunk(
			first.columns.map((_, i) => concatColumns(chunks.map(({ columns }) => columns[i]!.full()))),
			rows,
		);
	}
}

export interface WriterOptions {
	/** The rows come from a query, whose nulls may stand for the default. */
	readonly fromQuery?: boolean;
	/** The rows come from a query that does not end. */
	readonly streaming?: boolean;
	/** `PARTITION BY` of the statement. */
	readonly partitionBy?: Expression | undefined;
}

/** Takes the rows of an `INSERT`: turns small blocks into larger ones, fills in the columns that are not there and writes all that. */
export class TableWriter implements Sink {
	readonly header: Header;
	readonly #context: QueryContext;
	readonly #filler: DefaultsFiller;
	readonly #squasher: Squasher | undefined;
	#sink: Sink;
	/** Opens another sink; only for queries that do not end, whose rows must be readable before that. */
	readonly #open: (() => Sink | Promise<Sink>) | undefined;
	/** Rows that the sink may not have made readable yet. */
	#isUnsettled = false;

	private constructor(
		header: Header,
		context: QueryContext,
		filler: DefaultsFiller,
		squasher: Squasher | undefined,
		sink: Sink,
		open: (() => Sink | Promise<Sink>) | undefined,
	) {
		this.header = header;
		this.#context = context;
		this.#filler = filler;
		this.#squasher = squasher;
		this.#sink = sink;
		this.#open = open;
	}

	/** `given` are the columns with values, as {@link insertedColumns} finds them. */
	static async open(table: Table, given: Header, context: QueryContext, options: WriterOptions = {}): Promise<TableWriter> {
		const { settings } = context;
		const { columns } = table.metadata;
		const { features } = table;
		const isGiven = new Set(given.map(({ name }) => name));
		let required = columns.physical;
		if (table.leavesOutColumns(settings)) {
			required = columns.all.filter(({ name, defaultKind, defaultExpression }) => {
				return isGiven.has(name) || (defaultExpression !== undefined && defaultKind !== "alias" && defaultKind !== "ephemeral");
			});
		}
		const names = required.map(({ name }) => name);
		const open = () => table.write(context, names, options);
		const sink = await open();
		const fillerOptions = {
			nullAsDefault: (options.fromQuery ?? false) && settings.bool("insert_null_as_default"),
			streaming: features.streaming || (options.streaming ?? false),
		};
		const filler = await whenReady(() => new DefaultsFiller(given, sink.header, columns, context, fillerOptions));
		const { insertBlocks = "large" } = features;
		let squasher: Squasher | undefined;
		if (insertBlocks === "small") squasher = new Squasher(settings.number("max_block_size"), 0);
		else if (insertBlocks === "large") {
			squasher = new Squasher(settings.number("min_insert_block_size_rows"), settings.number("min_insert_block_size_bytes"));
		}
		return new TableWriter(given, context, filler, squasher, sink, options.streaming ? open : undefined);
	}

	async #pass(chunk: Chunk): Promise<void> {
		const block = new Block(
			this.header.map(({ name, type }, i) => ({ name, type, column: chunk.columns[i]!.full() })),
			chunk.rows,
		);
		const filled = await whenReady(() => this.#filler.fill(block));
		const columns = this.#sink.header.map(({ type }, i) => {
			const { column, type: from } = filled.columns[i]!;
			return castColumn(column, from, type, this.#context);
		});
		checkNestedSizes(this.#sink.header, columns);
		this.#isUnsettled = true;
		await this.#sink.write(chunk.with(columns));
	}

	async write(chunk: Chunk): Promise<void> {
		this.#context.checkCancelled();
		const { progress } = this.#context;
		progress.writtenRows += chunk.rows;
		progress.writtenBytes += chunk.byteSize;
		this.#context.root.quota?.use("written_bytes", chunk.byteSize);
		if (!this.#squasher) return this.#pass(chunk);
		if (chunk.rows === 0) return;
		const ready = this.#squasher.add(chunk);
		if (ready) await this.#pass(ready);
		if (this.#open) await (ready ? this.#settle() : this.idle());
	}

	/** Makes the rows that the table has got readable. */
	async #settle(): Promise<void> {
		if (!this.#isUnsettled) return;
		this.#isUnsettled = false;
		if (this.#sink.flush) await this.#sink.flush();
		else if (this.#open) {
			await this.#sink.finish();
			this.#sink = await this.#open();
		}
	}

	/** Writes rows of a query without an end that have waited for long. Has to be called now and then while there are no new ones. */
	async idle(): Promise<void> {
		const old = this.#squasher?.takeOld();
		if (!old) return;
		await this.#pass(old);
		await this.#settle();
	}

	/** Writes all rows that are held back to make larger blocks. */
	async flush(): Promise<void> {
		const rest = this.#squasher?.take();
		if (rest) await this.#pass(rest);
		await this.#settle();
	}

	async finish(): Promise<void> {
		const rest = this.#squasher?.take();
		if (rest) await this.#pass(rest);
		await this.#sink.finish();
	}

	abort(error: unknown): void {
		this.#sink.abort(error);
	}
}
