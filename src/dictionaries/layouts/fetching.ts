import { type Column, concatColumns } from "../../columns/index.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { Dictionary } from "../dictionary.ts";
import { Fetches } from "../fetches.ts";
import { HierarchyTree } from "../hierarchy.ts";
import { type KeyIndex, makeKeyIndex } from "../key-index.ts";
import type { Blocks } from "../sources/source.ts";

/** Rows that the source gave for some keys. */
export interface FetchedRows {
	readonly rows: number;
	/** Gives each key a number. */
	readonly index: KeyIndex;
	/** By row the number of its key. */
	readonly numbers: Int32Array;
	/** The attributes. */
	readonly columns: readonly Column[];
}

/** Keys without repetitions. */
export function distinctKeys(keys: readonly Column[], isSimple: boolean): readonly Column[] {
	const rows = keys[0]!.size;
	const added = makeKeyIndex(isSimple).add(keys, rows);
	return added.length === rows ? keys : keys.map((key) => key.gather(added));
}

/** A dictionary that asks its source for the keys of a query. */
export abstract class FetchingDictionary extends Dictionary {
	readonly #fetches = new Fetches<FetchedRows>();

	protected get isSimple(): boolean {
		return this.structure.id !== undefined;
	}

	/** Reads the rows with some keys, which must be there only once each. */
	protected async fetch(keys: readonly Column[]): Promise<FetchedRows> {
		return keys[0]!.size === 0 ? this.#collect([]) : this.#collect(this.source.loadKeys(keys));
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
		return { rows, index, numbers: index.find(keys, rows), columns: columns.slice(keyCount) };
	}

	/** Rows with some keys. Throws `NotReady` while they are on their way. */
	protected fetched(keys: readonly Column[], context: QueryContext): FetchedRows {
		const distinct = distinctKeys(keys, this.isSimple);
		return this.#fetches.get(distinct, context, `Rows of dictionary ${this.fullName}`, () => this.fetch(distinct));
	}

	/** Asks for the parents of keys, then for theirs, and so on. */
	protected override treeAbove(keys: Column, context: QueryContext): HierarchyTree {
		const { hierarchy } = this.structure;
		const tree = new HierarchyTree(hierarchy!.nullValue);
		const attribute = this.structure.indexOf(hierarchy!.name);
		const asked = makeKeyIndex(true);
		let level = keys;
		let count = 0;
		let found = 0;
		while (level.size > 0) {
			const { places, columns } = this.find([level], context);
			const rows = places.filter((place) => place >= 0);
			count += level.size;
			found += rows.length;
			if (rows.length === 0) break;
			const parents = columns[attribute]!.gather(rows);
			tree.add(level.gather(Int32Array.from(places.keys()).filter((row) => places[row]! >= 0)), parents);
			level = tree.parentsOf(parents);
			level = level.gather(asked.add([level], level.size));
		}
		this.count(count, found);
		return tree;
	}
}
