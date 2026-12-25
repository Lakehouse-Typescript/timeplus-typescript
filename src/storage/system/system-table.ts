import type { Value } from "../../columns/index.ts";
import { Block, type NameAndType } from "../../common/block.ts";
import { randomUuid } from "../../common/uuid.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { parseValue } from "../../interpreter/convert-value.ts";
import { fetchDatabases } from "../../interpreter/fetch-tables.ts";
import type { CreateQuery } from "../../parser/ast.ts";
import { backQuote, parseExpression, parseStatement } from "../../parser/index.ts";
import { Chunk } from "../../processors/chunk.ts";
import type { Operator } from "../../processors/operator.ts";
import { ChunksSource } from "../../processors/operators/sources.ts";
import { PipelineModel } from "../../processors/pipeline-model.ts";
import { FilterableSource, type PlanOutput } from "../../processors/plan.ts";
import { type DataType, type DateTime64Type, isArray, isMap, isNullable, isTuple, parseType, types } from "../../types/index.ts";
import { type ColumnDescription, ColumnsDescription } from "../columns.ts";
import { filterOf } from "../filter-of.ts";
import { metadataOf, pickColumns } from "../rows-table.ts";
import { type ReadRequest, Table } from "../table.ts";
import { filterBlock, splitFilter } from "../virtual-filter.ts";

/**
 * What a cell may be given as. Texts are read as values of the type of the column, so enums, uuids and addresses can be texts. Times
 * are in milliseconds since 1970. Nothing at all stands for the default of the type.
 */
export type Cell = Value | undefined | boolean | readonly Cell[] | ReadonlyMap<string, Cell>;

/** The type of a column, and what it has for the thing that a row is about. */
export type SystemColumn<Item> = readonly [type: string, cell?: (item: Item, context: QueryContext) => Cell];

export type SystemColumns<Item> = Readonly<Record<string, SystemColumn<Item>>>;

export interface SystemTableDefinition<Item> {
	readonly name: string;
	/** Name of the engine if it is not `System` with the name of the table. */
	readonly engine?: string;
	readonly columns: SystemColumns<Item>;
	/** `ALIAS` columns, which come after the others. */
	readonly aliases?: Readonly<Record<string, readonly [type: string, expression: string]>>;
	readonly comments?: Readonly<Record<string, string>>;
	/** Columns that are not listed. */
	readonly virtuals?: SystemColumns<Item>;
	/** Cheap columns. Rows that do not meet the conditions on them are left out before the other columns are worked out. */
	readonly filterBy?: readonly string[];
	/** The items are tables or parts of them, so databases of other servers have to be asked. The table has a column `database`. */
	readonly listsTables?: boolean;
	/** Name of the step or of the processor if it has one of its own. */
	readonly step?: string;
	readonly processor?: string;
	/** The things that the table has a row for. */
	items(context: QueryContext): Iterable<Item> | Promise<Iterable<Item>>;
	/** Finds out what takes waiting for the columns that a query wants. */
	prepare?(items: readonly Item[], columns: ReadonlySet<string>, context: QueryContext): Promise<void>;
}

/** `part_log` → `PartLog` */
const camelCase = (name: string): string => name.replace(/(?:^|_)(\w)/g, (_, letter: string) => letter.toUpperCase());

/** The value that a cell stands for. */
export function cellValue(cell: Cell, type: DataType): Value {
	if (cell === undefined) return type.defaultValue();
	if (cell === null) return null;
	if (isNullable(type)) return cellValue(cell, type.nested);
	if (isMap(type))
		return Array.from(cell as ReadonlyMap<string, Cell>, ([key, one]) => [cellValue(key, type.key), cellValue(one, type.value)]);
	if (Array.isArray(cell)) {
		if (isTuple(type)) return cell.map((element, i) => cellValue(element, type.elements[i]!));
		return isArray(type) ? cell.map((element) => cellValue(element, type.nested)) : cell;
	}
	switch (typeof cell) {
		case "string":
			return type.id === "string" || type.id === "fixed_string" ? cell : parseValue(cell, type);
		case "boolean":
			return cell ? 1 : 0;
		case "number":
			break;
		default:
			return cell as Value;
	}
	switch (type.id) {
		case "datetime":
			return Math.floor(cell / 1000);
		case "date":
			return Math.floor(cell / 86400000);
		case "datetime64":
			return (BigInt(Math.round(cell * 1000)) * 10n ** BigInt((type as DateTime64Type).scale)) / 1000000n;
		case "int64":
		case "uint64":
			return BigInt(Math.trunc(cell));
		default:
			return cell;
	}
}

/** A table that shows what the engine knows about itself. Its rows are made anew for each query. */
class SystemTable<Item> extends Table {
	readonly engine: string;
	readonly table: SystemTableDefinition<Item>;
	readonly #virtuals: readonly NameAndType[];

	constructor(table: SystemTableDefinition<Item>) {
		const { name, columns, aliases = {}, comments = {}, virtuals = {} } = table;
		const list: ColumnDescription[] = [];
		for (const [column, [type]] of Object.entries(columns)) {
			list.push({ name: column, type: parseType(type), comment: comments[column] ?? "" });
		}
		for (const [column, [type, expression]] of Object.entries(aliases)) {
			const defaultExpression = parseExpression(expression);
			list.push({ name: column, type: parseType(type), defaultKind: "alias", defaultExpression, comment: "" });
		}
		super({ database: "system", name, uuid: randomUuid() }, metadataOf(new ColumnsDescription(list)));
		this.engine = table.engine ?? `System${camelCase(name)}`;
		this.table = table;
		this.#virtuals = Object.entries(virtuals).map(([column, [type]]) => ({ name: column, type: parseType(type) }));
	}

	override get features() {
		return { system: true };
	}

	override get virtuals(): readonly NameAndType[] {
		return this.#virtuals;
	}

	override read({ columns }: ReadRequest): ReadSystemTableStep<Item> {
		return new ReadSystemTableStep(this, columns);
	}

	/** Cells of some columns for some items. */
	blockOf(header: readonly NameAndType[], items: readonly Item[], context: QueryContext): Block {
		const { columns, virtuals } = this.table;
		const cells = header.map(({ name, type }) => {
			const cell = (columns[name] ?? virtuals?.[name])?.[1];
			return { name, type, column: type.columnOf(items.map((item) => cellValue(cell?.(item, context), type))) };
		});
		return new Block(cells, items.length);
	}
}

/** Makes a table when it is needed. */
export type TableMaker = readonly [name: string, make: () => Table];

export const defineTable = <Item>(definition: SystemTableDefinition<Item>): TableMaker => [
	definition.name,
	() => new SystemTable(definition),
];

class ReadSystemTableStep<Item> extends FilterableSource {
	readonly name: string;
	readonly #table: SystemTable<Item>;
	readonly #header: NameAndType[];
	#block: Block | undefined;

	constructor(table: SystemTable<Item>, columns: readonly string[]) {
		super();
		this.name = table.table.step ?? "ReadFromStorage";
		if (!table.table.step) this.description = table.engine;
		this.#table = table;
		this.#header = pickColumns(table, columns);
	}

	protected override computeOutput(): PlanOutput {
		return { header: this.#header, streaming: false, singleStream: true };
	}

	/** The things that meet the conditions on some columns. `blockOf` gives the columns that are asked for. */
	async #matching<T>(
		items: readonly T[],
		by: readonly string[],
		blockOf: (names: readonly string[]) => Block,
		context: QueryContext,
	): Promise<readonly T[]> {
		const filter = by.length > 0 ? filterOf(this.filters, context) : undefined;
		const cheap = filter && splitFilter(filter, new Set(by));
		if (!cheap) return items;
		const keys = blockOf(cheap.inputs.map(({ name }) => name));
		const places = { name: "", type: types.uint32, column: types.uint32.columnOf(items.keys()) };
		const { rows, columns } = await filterBlock(new Block([...keys.columns, places], items.length), cheap, context);
		const { column } = columns.at(-1)!;
		return Array.from({ length: rows }, (_, row) => items[column.get(row) as number]!);
	}

	/** Has the databases of other servers find out which tables they have, if the query wants to know. */
	async #fetchTables(context: QueryContext): Promise<void> {
		const names = [...context.catalog.remote.keys()];
		if (names.length === 0) return;
		const column = { name: "database", type: types.string, column: types.string.columnOf(names) };
		await fetchDatabases(await this.#matching(names, ["database"], () => new Block([column], names.length), context), context);
	}

	override async prepare(context: QueryContext): Promise<void> {
		const table = this.#table;
		const { filterBy = [], listsTables } = table.table;
		if (listsTables) await this.#fetchTables(context);
		const all = [...(await table.table.items(context))];
		const items = await this.#matching(all, filterBy, (names) => table.blockOf(pickColumns(table, names), all, context), context);
		await table.table.prepare?.(items, new Set(this.#header.map(({ name }) => name)), context);
		this.#block = table.blockOf(this.#header, items, context);
	}

	get #processor(): string {
		return this.#table.table.processor ?? "SourceFromSingleChunk";
	}

	build(): Operator {
		const { columns, rows } = this.#block!;
		const data = columns.map(({ column }) => column);
		return new ChunksSource(this.#processor, this.#header, rows > 0 ? [new Chunk(data, rows)] : []);
	}

	override modelPipeline(): PipelineModel {
		const model = new PipelineModel(this.#header);
		if (!this.#table.table.step) return model.source(this.#processor, 1);
		// Proton does not list the processors of steps that keep them for themselves.
		model.streams = 1;
		return model;
	}
}

/** The statement that would make a table of the engine, for `SHOW CREATE`. */
export function definitionOfSystemTable({ id, engine, metadata }: Table): CreateQuery {
	const columns = Array.from(metadata.columns, ({ name, type }) => `${backQuote(name)} ${type.name}`);
	const text = `CREATE STREAM system.${id.name} (${columns.join(", ")}) ENGINE = ${engine}() COMMENT 'SYSTEM TABLE is built on the fly.'`;
	const definition = parseStatement(text, { maxDepth: 0, maxSize: 0 }) as CreateQuery;
	delete definition.storage!.engine!.noBrackets;
	return definition;
}
