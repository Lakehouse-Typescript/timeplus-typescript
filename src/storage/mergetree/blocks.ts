import { type Column, concatColumns } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import type { ActionsDag } from "../../interpreter/actions.ts";
import { CompiledActions } from "../../interpreter/actions.ts";

/** Puts blocks with the same columns under each other. */
export function concatBlocks(blocks: readonly Block[]): Block {
	if (blocks.length === 1) return blocks[0]!;
	const columns = blocks[0]!.columns.map((column, i) => ({
		...column,
		column: concatColumns(blocks.map((block) => block.columns[i]!.column.full())),
	}));
	return new Block(
		columns,
		blocks.reduce((total, { rows }) => total + rows, 0),
	);
}

/** Changes the order of rows. */
export function gatherRows(block: Block, rows: Int32Array): Block {
	return new Block(
		block.columns.map((column) => ({ ...column, column: column.column.gather(rows) })),
		rows.length,
	);
}

export function reversedRows(block: Block): Block {
	const last = block.rows - 1;
	return gatherRows(
		block,
		Int32Array.from({ length: block.rows }, (_, row) => last - row),
	);
}

export const filterRows = (block: Block, mask: Uint8Array, count: number): Block =>
	new Block(
		block.columns.map((column) => ({ ...column, column: column.column.filter(mask, count) })),
		count,
	);

/** Picks some columns, in a given order. */
export function pickColumns(block: Block, names: Iterable<string>): Block {
	return new Block(
		Array.from(names, (name) => block.find(name)!),
		block.rows,
	);
}

/** Adds columns, or puts them in the place of those with the same name. */
export function withColumns(block: Block, columns: Header, values: readonly Column[]): Block {
	const added = columns.map(({ name, type }, i) => ({ name, type, column: values[i]! }));
	const names = new Map(added.map((column) => [column.name, column]));
	const kept = block.columns.map((column) => names.get(column.name) ?? column);
	return new Block([...kept, ...added.filter(({ name }) => !block.find(name))], block.rows);
}

const compiled = new WeakMap<ActionsDag, Map<string, CompiledActions>>();

/** Runs a graph over a block. The result has the outputs of the graph and the columns that it does not take. */
export function runActions(dag: ActionsDag, block: Block): Block {
	const key = block.columns.map(({ name, type }) => `${name} ${type.name}`).join("\n");
	let byHeader = compiled.get(dag);
	if (!byHeader) compiled.set(dag, (byHeader = new Map()));
	let actions = byHeader.get(key);
	if (!actions) byHeader.set(key, (actions = new CompiledActions(dag, block.header)));
	const { columns, rows } = actions.run(
		block.columns.map(({ column }) => column),
		block.rows,
	);
	return new Block(
		actions.header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
		rows,
	);
}

/** Adds the outputs of a graph to a block that keeps all its columns. */
export function addComputed(dag: ActionsDag, block: Block): Block {
	const result = runActions(dag, block);
	const missing = result.columns.filter(({ name }) => !block.find(name));
	return missing.length === 0 ? block : new Block([...block.columns, ...missing], block.rows);
}
