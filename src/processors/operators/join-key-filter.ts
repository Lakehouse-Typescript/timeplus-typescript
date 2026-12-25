import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { Chunk } from "../chunk.ts";
import { NO_GROUP } from "../hash-table/key-table.ts";
import { type Operator, Transform } from "../operator.ts";
import { KeyFinder } from "./distinct.ts";

/** The keys of one side of a join, collected while its rows pass. */
export class JoinKeys {
	readonly #mostRows: number;
	#header: Header | undefined;
	#finder: KeyFinder | undefined;
	#isComplete = false;

	/** Gives up when there are `mostRows` different keys. */
	constructor(mostRows: number) {
		this.#mostRows = mostRows;
	}

	start(header: Header): void {
		this.#header = header;
		this.#finder = new KeyFinder(header, undefined, true);
		this.#isComplete = false;
	}

	add(keys: readonly Column[], rows: number): void {
		if (!this.#finder) return;
		this.#finder.insert(keys, rows);
		if (this.#finder.size >= this.#mostRows) this.#finder = undefined;
	}

	/** All rows have passed. */
	complete(): void {
		this.#isComplete = true;
	}

	/** The rows whose keys are there, or nothing if that cannot be told. */
	select(keys: readonly Column[], header: Header, rows: number): Uint32Array | undefined {
		if (!this.#isComplete || !this.#finder) return undefined;
		if (!header.every(({ type }, i) => type.equals(this.#header![i]!.type))) return undefined;
		const found = this.#finder.find(keys, rows);
		const selected = new Uint32Array(rows);
		let count = 0;
		for (let row = 0; row < rows; row++) if (found[row] !== NO_GROUP) selected[count++] = row;
		return selected.subarray(0, count);
	}
}

/** Collects the keys of one side of a join, and leaves out rows whose keys the other side does not have if that is known already. */
export class JoinKeyFilterTransform extends Transform {
	readonly name = "FilterBySetOnTheFlyTransform";
	readonly #positions: readonly number[];
	readonly #keyHeader: Header;
	readonly #own: JoinKeys;
	readonly #other: JoinKeys | undefined;

	constructor(input: Operator, names: readonly string[], own: JoinKeys, other: JoinKeys | undefined) {
		super(input.header, input);
		this.#positions = names.map((name) => input.header.findIndex((column) => column.name === name));
		this.#keyHeader = this.#positions.map((position) => input.header[position]!);
		this.#own = own;
		this.#other = other;
		own.start(this.#keyHeader);
	}

	protected transform(chunk: Chunk): Chunk | undefined {
		const { columns, rows } = chunk;
		if (rows === 0) return chunk;
		const keys = this.#positions.map((position) => columns[position]!);
		this.#own.add(keys, rows);
		const selected = this.#other?.select(keys, this.#keyHeader, rows);
		if (!selected || selected.length === rows) return chunk;
		if (selected.length === 0) return chunk.context && chunk.slice(0, 0);
		return chunk.with(
			columns.map((column) => column.gather(selected)),
			selected.length,
		);
	}

	protected override finish(): undefined {
		this.#own.complete();
	}
}
