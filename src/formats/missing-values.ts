/** Which cells of a block were not in the input, so that they get the default of their column. */
export class MissingValues {
	readonly #columns = new Map<number, Uint8Array>();

	/** Marks a row of a column. */
	add(column: number, row: number): void {
		let mask = this.#columns.get(column);
		if (!mask || mask.length <= row) {
			const grown = new Uint8Array(Math.max(16, row + 1, (mask?.length ?? 0) * 2));
			if (mask) grown.set(mask);
			mask = grown;
			this.#columns.set(column, mask);
		}
		mask[row] = 1;
	}

	/** Marks the first `rows` rows of a column. */
	addRows(column: number, rows: number): void {
		this.#columns.set(column, new Uint8Array(rows).fill(1));
	}

	/** One byte per row, not 0 if the row was missing; rows behind the end were there. Undefined if none was missing. */
	maskOf(column: number): Uint8Array | undefined {
		return this.#columns.get(column);
	}

	has(column: number, row: number): boolean {
		return (this.#columns.get(column)?.[row] ?? 0) !== 0;
	}

	/** Takes back all marks from `row` on, because the rows from there on were dropped. */
	truncate(row: number): void {
		for (const mask of this.#columns.values()) if (row < mask.length) mask.fill(0, row);
	}

	get isEmpty(): boolean {
		return this.#columns.size === 0;
	}

	clear(): void {
		this.#columns.clear();
	}
}
