import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { Chunk } from "../chunk.ts";
import { NO_GROUP } from "../hash-table/key-table.ts";
import { GeneratorOperator, type Operator } from "../operator.ts";
import { KeyFinder } from "./distinct.ts";

/** The keys of one side of a join, collected while its rows pass. */
export class JoinKeys {
	readonly mostRows: number;
	#header: Header | undefined;
	#finder: KeyFinder | undefined;
	#isComplete = false;
	/** Reads about {@link mostRows} rows of this side before they are asked for. */
	readHead: (() => Promise<void>) | undefined;

	/** Gives up when there are `mostRows` different keys. */
	constructor(mostRows: number) {
		this.mostRows = mostRows;
	}

	start(header: Header): void {
		this.#header = header;
		this.#finder = new KeyFinder(header, undefined, true);
		this.#isComplete = false;
	}

	add(keys: readonly Column[], rows: number): void {
		if (!this.#finder || rows === 0) return;
		this.#finder.insert(keys, rows);
		if (this.#finder.size >= this.mostRows) this.#finder = undefined;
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

/**
 * Collects the keys of one side of a join, and leaves out rows whose keys the other side does not have if that is known already. The right side
 * is read first. If it is large, the left one is read up to the same number of rows then, since it may end before that.
 */
export class JoinKeyFilterTransform extends GeneratorOperator {
	readonly name = "FilterBySetOnTheFlyTransform";
	readonly #positions: readonly number[];
	readonly #keyHeader: Header;
	readonly #own: JoinKeys;
	readonly #other: JoinKeys | undefined;
	readonly #isRight: boolean;
	readonly #source: AsyncGenerator<Chunk, void>;
	readonly #head: Chunk[] = [];
	/** Rows read so far. */
	#rows = 0;

	constructor(input: Operator, names: readonly string[], own: JoinKeys, other: JoinKeys | undefined, isRight: boolean) {
		super(input.header, [input]);
		this.#positions = names.map((name) => input.header.findIndex((column) => column.name === name));
		this.#keyHeader = this.#positions.map((position) => input.header[position]!);
		this.#own = own;
		this.#other = other;
		this.#isRight = isRight;
		this.#source = this.chunks(input);
		own.start(this.#keyHeader);
		own.readHead = async () => {
			while (this.#rows <= own.mostRows) {
				const chunk = await this.#read();
				if (!chunk) return;
				this.#head.push(chunk);
			}
		};
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		let isPaused = false;
		for (let chunk = this.#head.shift(); chunk; chunk = this.#head.shift()) yield chunk;
		for (;;) {
			if (this.#isRight && !isPaused && this.#rows > this.#own.mostRows) {
				isPaused = true;
				await this.#other?.readHead?.();
			}
			const chunk = await this.#read();
			if (!chunk) return;
			const selected = this.#select(chunk);
			if (selected) yield selected;
		}
	}

	#keysOf({ columns }: Chunk): Column[] {
		return this.#positions.map((position) => columns[position]!);
	}

	async #read(): Promise<Chunk | undefined> {
		const { value } = await this.#source.next();
		if (value) {
			this.#rows += value.rows;
			this.#own.add(this.#keysOf(value), value.rows);
		} else this.#own.complete();
		return value ?? undefined;
	}

	#select(chunk: Chunk): Chunk | undefined {
		const { columns, rows } = chunk;
		if (rows === 0) return chunk;
		const selected = this.#other?.select(this.#keysOf(chunk), this.#keyHeader, rows);
		if (!selected || selected.length === rows) return chunk;
		if (selected.length === 0) return chunk.context && chunk.slice(0, 0);
		return chunk.with(
			columns.map((column) => column.gather(selected)),
			selected.length,
		);
	}
}
