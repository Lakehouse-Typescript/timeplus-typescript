import { type Column, concatColumns } from "../../columns/index.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { Dictionary, type Found } from "../dictionary.ts";
import { HierarchyTree } from "../hierarchy.ts";
import { type KeyIndex, makeKeyIndex } from "../key-index.ts";
import type { Blocks, Loading } from "../sources/source.ts";

/** Rows that the source gave for some keys. */
export interface FetchedRows {
	readonly rows: number;
	readonly keys: readonly Column[];
	/** The attributes. */
	readonly columns: readonly Column[];
	/** Gives each key a number. */
	readonly index: KeyIndex;
	/** By number of the key the last row with it, which is the one that counts. */
	readonly last: Int32Array;
}

/** Keys without repetitions. */
export function distinctKeys(keys: readonly Column[], isSimple: boolean): readonly Column[] {
	const rows = keys[0]!.size;
	const added = makeKeyIndex(isSimple).add(keys, rows);
	return added.length === rows ? keys : keys.map((key) => key.gather(added));
}

/** By key the row that was fetched for it, or -1. */
export function rowsOf({ index, last }: FetchedRows, keys: readonly Column[]): Int32Array {
	const places = index.find(keys, keys[0]!.size);
	for (let i = 0; i < places.length; i++) if (places[i]! >= 0) places[i] = last[places[i]!]!;
	return places;
}

/** A dictionary that asks its source for the keys of a query. */
export abstract class FetchingDictionary extends Dictionary {
	protected get isSimple(): boolean {
		return this.structure.id !== undefined;
	}

	/** Reads the rows with some keys, which must be there only once each. */
	protected async fetch(keys: readonly Column[]): Promise<FetchedRows> {
		return this.#collect(keys[0]!.size === 0 ? [] : await this.ask(keys));
	}

	protected ask(keys: readonly Column[]): Loading {
		return this.source.loadKeys(keys);
	}

	async #collect(blocks: Blocks | []): Promise<FetchedRows> {
		const header = [...this.structure.keyHeader, ...this.structure.attributes];
		const parts: Column[][] = [];
		for await (const { columns, rows } of blocks) if (rows > 0) parts.push(columns.map(({ column }) => column.full()));
		const columns = header.map(({ type }, i) => (parts.length === 0 ? type.createColumn() : concatColumns(parts.map((part) => part[i]!))));
		const keyCount = this.structure.keyNames.length;
		const keys = columns.slice(0, keyCount);
		const rows = keys[0]!.size;
		const index = makeKeyIndex(this.isSimple);
		index.add(keys, rows);
		const last = new Int32Array(index.size);
		for (const [row, number] of index.find(keys, rows).entries()) last[number] = row;
		return { rows, keys, columns: columns.slice(keyCount), index, last };
	}

	/** Asks for the parents of keys, then for theirs, and so on. */
	protected override treeAbove(keys: Column, context: QueryContext): HierarchyTree {
		const { hierarchy } = this.structure;
		const tree = new HierarchyTree(hierarchy!.nullValue);
		const attribute = this.structure.indexOf(hierarchy!.name);
		const asked = makeKeyIndex(true);
		const lookups: Found[] = [];
		let level = keys;
		while (level.size > 0) {
			const found = this.find([level], context);
			const { places } = found;
			lookups.push(found);
			const rows = places.filter((place) => place >= 0);
			if (rows.length === 0) break;
			const parents = found.column(attribute).gather(rows);
			tree.add(level.gather(Int32Array.from(places.keys()).filter((row) => places[row]! >= 0)), parents);
			level = tree.parentsOf(parents);
			level = level.gather(asked.add([level], level.size));
		}
		for (const found of lookups) this.countKeys(found);
		return tree;
	}
}
