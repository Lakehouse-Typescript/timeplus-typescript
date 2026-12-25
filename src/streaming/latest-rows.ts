import { type Column, concatColumns } from "../columns/index.ts";

/** A few columns of rows that came together, some of which may be out of date. */
interface Block {
	readonly columns: readonly Column[];
	/** The key of each row, by number. */
	readonly groups: Uint32Array;
	readonly bytes: number;
	/** How many of the rows are the latest of their keys. */
	alive: number;
}

/** Blocks with fewer rows than this are put together when there are many of them. */
const smallBlock = 8192;
const manyBlocks = 256;
/** So many old rows are kept whatever else there is. */
const oldRowsAllowed = 65536;

const nowhere = 0xffffffff;

/** The latest row of each key. Keys are numbers that count from 0. */
export class LatestRows {
	readonly #blocks: (Block | undefined)[] = [];
	/** Numbers of blocks that are gone. */
	readonly #free: number[] = [];
	/** Where the row of each key is: a block and a place in it. */
	#block = new Uint32Array(64).fill(nowhere);
	#row = new Uint32Array(64);
	/** Rows in all blocks, also old ones. */
	#total = 0;
	#alive = 0;
	#small = 0;
	#bytes = 0;

	/** Number of keys. */
	get size(): number {
		return this.#alive;
	}

	/** Bytes of all rows that are kept, and of the places of the keys. */
	get byteSize(): number {
		return this.#bytes + this.#block.byteLength + this.#row.byteLength;
	}

	/**
	 * Takes in rows whose keys have the numbers `groups`, all below `keys`. They are not the latest ones of their keys until
	 * {@link update} says so. Returns the number of the block.
	 */
	add(columns: readonly Column[], groups: Uint32Array, keys: number): number {
		this.#tidy();
		if (keys > this.#block.length) {
			const length = Math.max(keys, this.#block.length * 2);
			const blocks = new Uint32Array(length).fill(nowhere, this.#block.length);
			blocks.set(this.#block);
			const rows = new Uint32Array(length);
			rows.set(this.#row);
			this.#block = blocks;
			this.#row = rows;
		}
		return this.#put(columns, groups, 0);
	}

	/** The block with the row of a key, or -1. */
	blockOf(group: number): number {
		return this.#block[group]! | 0;
	}

	rowOf(group: number): number {
		return this.#row[group]!;
	}

	columnsOf(block: number): readonly Column[] {
		return this.#blocks[block]!.columns;
	}

	/** Makes a row of a block the latest one of its key. */
	update(group: number, block: number, row: number): void {
		const old = this.#block[group]!;
		if (old === nowhere) this.#alive++;
		else this.#blocks[old]!.alive--;
		this.#blocks[block]!.alive++;
		this.#block[group] = block;
		this.#row[group] = row;
	}

	/** All rows of a block are the latest ones of their keys, which are new. */
	updateAll(block: number): void {
		const { groups } = this.#blocks[block]!;
		for (let row = 0; row < groups.length; row++) this.update(groups[row]!, block, row);
	}

	/** Throws old rows away if there are too many, and puts small blocks together. */
	#tidy(): void {
		const isWasteful = this.#total > 2 * this.#alive + oldRowsAllowed;
		if (!isWasteful && this.#small < manyBlocks) return;
		this.#merge(({ alive, groups }) => (isWasteful ? alive < groups.length : alive === 0 || groups.length < smallBlock));
	}

	/** Makes one block of the latest rows of some blocks. */
	#merge(isMeant: (block: Block) => boolean): void {
		const parts: Column[][] = [];
		const groups: number[] = [];
		for (const [number, block] of this.#blocks.entries()) {
			if (!block || !isMeant(block)) continue;
			this.#blocks[number] = undefined;
			this.#free.push(number);
			this.#total -= block.groups.length;
			this.#bytes -= block.bytes;
			if (block.groups.length < smallBlock) this.#small--;
			if (block.alive === 0) continue;
			const rows = new Uint32Array(block.alive);
			let count = 0;
			for (let row = 0; row < block.groups.length; row++) {
				const group = block.groups[row]!;
				if (this.#block[group] !== number || this.#row[group] !== row) continue;
				rows[count++] = row;
				groups.push(group);
			}
			parts.push(block.columns.map((column) => (count === column.size ? column : column.gather(rows))));
		}
		if (parts.length === 0) return;
		const columns = parts[0]!.map((_, i) => concatColumns(parts.map((part) => part[i]!)));
		const number = this.#put(columns, Uint32Array.from(groups), groups.length);
		for (let row = 0; row < groups.length; row++) {
			this.#block[groups[row]!] = number;
			this.#row[groups[row]!] = row;
		}
	}

	#put(columns: readonly Column[], groups: Uint32Array, alive: number): number {
		const rows = groups.length;
		const bytes = columns.reduce((total, column) => total + column.byteSize(), groups.byteLength);
		const block = { columns, groups, bytes, alive };
		this.#total += rows;
		this.#bytes += bytes;
		if (rows < smallBlock) this.#small++;
		const number = this.#free.pop();
		if (number === undefined) return this.#blocks.push(block) - 1;
		this.#blocks[number] = block;
		return number;
	}

	/** The latest rows of all keys, or nothing if there are none. */
	all(): readonly Column[] | undefined {
		this.#merge(() => true);
		return this.#blocks.find((block) => block)?.columns;
	}
}
