import { type Column, concatColumns } from "../columns/index.ts";

interface Part {
	readonly start: number;
	readonly rows: number;
	readonly columns: readonly Column[];
}

const NO_ROWS = new Int32Array(0);

/** Rows that get a number when they are added, and are looked up by it. */
export class RowStore {
	/** Never changed, only replaced: who holds it can go on with the rows as they were. */
	#parts: readonly Part[] = [];
	#size = 0;

	get size(): number {
		return this.#size;
	}

	/** Adds rows, and returns the number of the first one. */
	append(columns: readonly Column[], rows: number): number {
		const start = this.#size;
		if (rows === 0) return start;
		const parts = [...this.#parts, { start, rows, columns }];
		// Parts that are about as large as those behind them become one, so that there are never many.
		while (parts.length > 1 && parts.at(-2)!.rows <= 2 * parts.at(-1)!.rows) {
			const [first, second] = parts.splice(-2) as [Part, Part];
			const joined = first.columns.map((column, i) => concatColumns([column, second.columns[i]!]));
			parts.push({ start: first.start, rows: first.rows + second.rows, columns: joined });
		}
		this.#parts = parts;
		this.#size += rows;
		return start;
	}

	/** Keeps only some rows, which get new numbers in that order. */
	keepOnly(rows: Int32Array): void {
		const column = this.pick(rows);
		const count = this.#parts[0]?.columns.length ?? 0;
		this.#parts = rows.length === 0 ? [] : [{ start: 0, rows: rows.length, columns: Array.from({ length: count }, (_, i) => column(i)) }];
		this.#size = rows.length;
	}

	/** Gives the columns with the values of some rows, as they are now. There must be at least one row. */
	pick(rows: Int32Array): (column: number) => Column {
		const parts = this.#parts;
		if (parts.length === 1) return (i) => parts[0]!.columns[i]!.gather(rows);
		const partOf = new Uint8Array(rows.length);
		const counts = new Int32Array(parts.length);
		for (let i = 0; i < rows.length; i++) {
			let part = parts.length - 1;
			while (parts[part]!.start > rows[i]!) part--;
			partOf[i] = part;
			counts[part]!++;
		}
		const chosen = parts.map((_, i) => (counts[i] === 0 ? NO_ROWS : new Int32Array(counts[i]!)));
		const starts = new Int32Array(parts.length);
		for (let i = 1; i < parts.length; i++) starts[i] = starts[i - 1]! + counts[i - 1]!;
		const order = new Int32Array(rows.length);
		counts.fill(0);
		for (let i = 0; i < rows.length; i++) {
			const part = partOf[i]!;
			chosen[part]![counts[part]!] = rows[i]! - parts[part]!.start;
			order[i] = starts[part]! + counts[part]!++;
		}
		const used = parts.flatMap(({ columns }, i) => (chosen[i]!.length > 0 ? [{ columns, rows: chosen[i]! }] : []));
		return (i) => concatColumns(used.map((part) => part.columns[i]!.gather(part.rows))).gather(order);
	}
}
