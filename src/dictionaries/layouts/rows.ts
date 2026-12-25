import { type Column, concatColumns } from "../../columns/index.ts";
import { Block } from "../../common/block.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { serializeKeys } from "../../processors/hash-table/packing.ts";
import { Dictionary, type DictionaryArguments, type Found } from "../dictionary.ts";
import { HierarchyTree } from "../hierarchy.ts";
import { makeKeyIndex } from "../key-index.ts";
import { blockSize, valueSize } from "../memory.ts";

/** Rows of a source that has a column with the time of the last change, as they were when it was asked last. */
function mergeRows(saved: Block, updates: readonly Block[], keyCount: number, isSimple: boolean): Block {
	const keysOf = ({ columns }: Block): Column[] => columns.slice(0, keyCount).map(({ column }) => column);
	const index = makeKeyIndex(isSimple);
	const isKept = new Uint8Array(saved.rows).fill(1);
	index.add(keysOf(saved), saved.rows);
	// Of rows with the same key only the last one stays, and that only if there is no new one.
	const last = new Int32Array(index.size).fill(-1);
	const numbers = index.find(keysOf(saved), saved.rows);
	for (let row = 0; row < saved.rows; row++) {
		const number = numbers[row]!;
		if (last[number]! >= 0) isKept[last[number]!] = 0;
		last[number] = row;
	}
	for (const block of updates) for (const number of index.find(keysOf(block), block.rows)) if (number >= 0) isKept[last[number]!] = 0;
	const kept = isKept.reduce((sum, one) => sum + one, 0);
	const columns = saved.columns.map(({ name, type, column }, i) => ({
		name,
		type,
		column: concatColumns([column.filter(isKept, kept), ...updates.map(({ columns }) => columns[i]!.column)]),
	}));
	return new Block(columns, kept + updates.reduce((sum, { rows }) => sum + rows, 0));
}

function joinBlocks(blocks: readonly Block[]): Block {
	const [first] = blocks;
	const columns = first!.columns.map(({ name, type }, i) => ({
		name,
		type,
		column: concatColumns(blocks.map(({ columns }) => columns[i]!.column)),
	}));
	return new Block(
		columns,
		blocks.reduce((sum, { rows }) => sum + rows, 0),
	);
}

/** How many rows a block of the source had, and how many of them were kept. */
export interface LoadedBlock {
	readonly rows: number;
	readonly added: number;
}

/** A dictionary that keeps all rows, each with a number. A way from keys to numbers is what the layouts differ in. */
export abstract class RowsDictionary extends Dictionary {
	protected readonly previous: RowsDictionary | undefined;
	/** The key and the attributes by number of the row. */
	protected keys: readonly Column[] = [];
	protected columns: readonly Column[] = [];
	protected readonly blocks: LoadedBlock[] = [];
	/** All rows of a source that gives only what is new later on. */
	protected saved: Block | undefined;
	#tree: HierarchyTree | undefined;

	constructor(args: DictionaryArguments) {
		super(args);
		const { previous } = args;
		this.previous = previous instanceof RowsDictionary ? previous : undefined;
	}

	/** Takes the rows of a block that are to be kept, and returns them. */
	protected abstract addKeys(keys: readonly Column[], block: Block): Int32Array;

	/** Numbers of the rows in the order in which Proton gives them. */
	protected abstract order(): Uint32Array;

	/** Columns in front of the attributes. */
	protected get keyCount(): number {
		return this.structure.keyNames.length;
	}

	get isSimple(): boolean {
		return this.structure.id !== undefined;
	}

	async *#rows(): AsyncIterable<Block> {
		const { source } = this;
		if (!source.hasUpdateField) {
			yield* await source.loadAll();
			return;
		}
		const blocks: Block[] = [];
		for await (const block of await source.loadUpdated()) if (block.rows > 0) blocks.push(block);
		const saved = this.previous?.saved;
		if (saved && saved.rows > 0) this.saved = mergeRows(saved, blocks, this.keyCount, this.isSimple && this.keyCount === 1);
		else if (blocks.length > 0) this.saved = joinBlocks(blocks);
		if (this.saved) yield this.saved;
	}

	async load(): Promise<void> {
		const { keyCount } = this;
		const parts: Column[][] = [];
		for await (const block of this.#rows()) {
			if (block.rows === 0) continue;
			const columns = block.columns.map(({ column }) => column.full());
			const added = this.addKeys(columns.slice(0, keyCount), block);
			this.blocks.push({ rows: block.rows, added: added.length });
			parts.push(added.length === block.rows ? columns : columns.map((column) => column.gather(added)));
		}
		const columns = this.structure.sourceHeader.map(({ type }, i) =>
			parts.length === 0 ? type.createColumn() : concatColumns(parts.map((part) => part[i]!)),
		);
		this.keys = columns.slice(0, keyCount);
		this.columns = columns.slice(keyCount);
		this.finish();
		this.checkRows();
	}

	/** Called once all rows are there. */
	protected finish(): void {}

	/** Attributes of what was found by number. */
	protected foundRows(places: Int32Array): Found {
		return { places, column: (attribute) => this.columns[attribute]! };
	}

	#treeOfAll(): HierarchyTree {
		if (this.#tree) return this.#tree;
		const { hierarchy } = this.structure;
		const tree = new HierarchyTree(hierarchy!.nullValue);
		const order = this.hierarchyOrder();
		const parents = this.columns[this.structure.indexOf(hierarchy!.name)]!;
		if (this.elementCount > 0) tree.add(this.keys[0]!.gather(order), parents.gather(order));
		this.#tree = tree;
		return tree;
	}

	protected hierarchyOrder(): Uint32Array {
		return this.order();
	}

	protected override treeAbove(): HierarchyTree {
		return this.#treeOfAll();
	}

	protected override treeBelow(): HierarchyTree {
		return this.#treeOfAll();
	}

	override get hierarchicalIndexBytes(): number {
		return this.structure.hierarchy?.bidirectional ? this.#treeOfAll().byteSize : 0;
	}

	/** Columns that a query can read besides the attributes. */
	protected namedKeys(rows: Uint32Array): Map<string, Column> {
		return new Map(this.structure.keyNames.map((name, i) => [name, this.keys[i]!.gather(rows)]));
	}

	*read(names: readonly string[], maxBlockSize: number, _context: QueryContext): Iterable<Block> {
		const order = this.order();
		const header = this.structure.tableHeader;
		for (let start = 0; start < order.length; start += maxBlockSize) {
			const rows = order.subarray(start, start + maxBlockSize);
			const known = this.namedKeys(rows);
			const attributes = names.filter((name) => !known.has(name));
			this.countLookups(attributes, this.foundRows(new Int32Array(rows)), false);
			yield new Block(
				names.map((name) => ({
					name,
					type: header.find((column) => column.name === name)!.type,
					column: known.get(name) ?? this.columns[this.structure.indexOf(name)]!.gather(rows),
				})),
				rows.length,
			);
		}
	}

	/** Bytes of the rows that are kept for updates and of the lists of children. */
	protected get extraBytes(): number {
		const saved = this.saved ? blockSize(this.saved.columns.map(({ column }) => column)) : 0;
		return saved + this.hierarchicalIndexBytes;
	}

	/** The keys as bytes, if they are not just numbers. */
	protected writtenKeys(): Column | undefined {
		return this.isSimple ? undefined : serializeKeys(this.keys.slice(0, this.structure.keyNames.length), this.keys[0]!.size);
	}

	protected get valueSizes(): number[] {
		return this.structure.attributes.map(({ nullValue }) => valueSize(nullValue));
	}
}
