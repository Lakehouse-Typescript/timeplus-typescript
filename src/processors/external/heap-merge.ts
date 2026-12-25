import type { Column } from "../../columns/index.ts";
import { compareAcross, type SortKey } from "../sort/compare.ts";
import { concatRows } from "../sort/merge-runs.ts";
import { MergeQueue } from "../sort/merge-queue.ts";
import type { RowOrder, SortedRows, SortedRun } from "./sorted-runs.ts";

/** Where the merge is in a run. */
interface Cursor {
	readonly source: SortedRun;
	block: SortedRows;
	keys: readonly SortKey[];
	columns: readonly Column[];
	at: number;
}

/** Rows on their way into one block, from blocks of several runs. */
class MergedRows {
	readonly #sources = new Map<SortedRows, number[]>();
	readonly #order: SortedRows[] = [];

	get rows(): number {
		return this.#order.length;
	}

	add(block: SortedRows, row: number): void {
		const rows = this.#sources.get(block);
		if (rows) rows.push(row);
		else this.#sources.set(block, [row]);
		this.#order.push(block);
	}

	take(): SortedRows {
		const next = new Map<SortedRows, number>();
		let start = 0;
		const parts = [...this.#sources].map(([block, rows]) => {
			next.set(block, start);
			start += rows.length;
			return { columns: block.columns.map((column) => column.gather(Uint32Array.from(rows))) };
		});
		const order = Uint32Array.from(this.#order, (block) => {
			const place = next.get(block)!;
			next.set(block, place + 1);
			return place;
		});
		const columns = concatRows(parts).map((column) => column.gather(order));
		this.#sources.clear();
		this.#order.length = 0;
		return { columns, rows: order.length };
	}
}

/**
 * Merges runs row by row. Rows with equal keys come in the order in which the heap of Proton gives them; that is not the order of the runs
 * if the keys are `unordered`. `breathe` is called now and then.
 */
export async function* mergeByHeap(
	sources: readonly SortedRun[],
	keys: RowOrder,
	blockSize: number,
	breathe: () => Promise<void>,
): AsyncGenerator<SortedRows, void> {
	const next = (cursor: Cursor): boolean => {
		const block = cursor.source.read();
		if (!block) return false;
		cursor.block = block;
		cursor.keys = keys.of(block.columns);
		cursor.columns = cursor.keys.map(({ column }) => column);
		cursor.at = 0;
		return true;
	};
	const compare = (a: Cursor, i: number, b: Cursor, j: number): number => compareAcross(a.columns, i, b.columns, j, a.keys);
	const cursors = sources.map((source): Cursor => ({ source, block: { columns: [], rows: 0 }, keys: [], columns: [], at: 0 }));
	const queue = new MergeQueue(cursors.filter(next), (a, b) => compare(a, a.at, b, b.at) > 0);
	const merged = new MergedRows();
	while (queue.size > 0) {
		const { top } = queue;
		// A block whose rows all come next is passed on as it is.
		if (top.at === 0 && (queue.size === 1 || compare(top, top.block.rows - 1, queue.second, 0) <= 0)) {
			if (merged.rows > 0) yield merged.take();
			yield top.block;
			top.at = top.block.rows;
		} else {
			merged.add(top.block, top.at++);
			if (merged.rows >= blockSize) yield merged.take();
		}
		if (top.at < top.block.rows) queue.update();
		else {
			queue.remove();
			if (next(top)) queue.push(top);
			await breathe();
		}
	}
	if (merged.rows > 0) yield merged.take();
}
