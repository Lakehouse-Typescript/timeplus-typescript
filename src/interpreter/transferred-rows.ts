import type { Column } from "../columns/index.ts";
import { Block, type Header } from "../common/block.ts";
import type { Settings } from "../common/settings.ts";
import type { SizeLimits } from "../processors/descriptions.ts";
import { checkSizeLimits } from "./set.ts";

export const transferLimits = (settings: Settings): SizeLimits => ({
	maxRows: settings.number("max_rows_to_transfer"),
	maxBytes: settings.number("max_bytes_to_transfer"),
	overflow: settings.string("transfer_overflow_mode") === "break" ? "break" : "throw",
});

/** Rows of a subquery that runs here for other servers (`GLOBAL IN` and `GLOBAL JOIN`), counted against the limits for them. */
export class TransferredRows {
	readonly header: Header;
	readonly #limits: SizeLimits;
	readonly #blocks: Block[] = [];
	#rows = 0;
	#bytes = 0;
	#isFull = false;

	constructor(header: Header, limits: SizeLimits) {
		this.header = header;
		this.#limits = limits;
	}

	/** At least one block, so that the columns are known. */
	get blocks(): readonly Block[] {
		return this.#blocks.length > 0 ? this.#blocks : [Block.empty(this.header)];
	}

	/** Counts rows. Returns false if no more of them are wanted. */
	count(columns: readonly Column[], rows: number): boolean {
		this.#rows += rows;
		for (const column of columns) this.#bytes += column.byteSize();
		return checkSizeLimits(this.#limits, this.#rows, this.#bytes, "IN/JOIN external table", "SET_SIZE_LIMIT_EXCEEDED");
	}

	/** Keeps rows. Returns false if no more of them are wanted. */
	add(columns: readonly Column[], rows: number): boolean {
		if (this.#isFull) return false;
		const full = columns.map((column) => column.full());
		if (rows > 0) {
			this.#blocks.push(
				new Block(
					this.header.map(({ name, type }, i) => ({ name, type, column: full[i]! })),
					rows,
				),
			);
		}
		this.#isFull = !this.count(full, rows);
		return !this.#isFull;
	}
}
