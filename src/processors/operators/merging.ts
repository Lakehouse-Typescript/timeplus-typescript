import { ColumnConst, concatColumns } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { Chunk } from "../chunk.ts";
import type { SortDescription } from "../descriptions.ts";
import { GeneratorOperator, type Operator } from "../operator.ts";
import { compareAcross } from "../sort/compare.ts";
import { mergeRuns, SortKeys } from "../sort/merge-runs.ts";

/** Merges inputs that are sorted alike, without reading any of them to its end first. Equal rows come in the order of the inputs. */
export class MergingSortedOperator extends GeneratorOperator {
	readonly name = "MergingSortedTransform";
	readonly #keys: SortKeys;
	readonly #blockSize: number;

	constructor(header: Header, inputs: readonly Operator[], order: SortDescription, blockSize: number) {
		super(header, inputs);
		this.#keys = new SortKeys(order, header);
		this.#blockSize = blockSize;
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const readers = this.inputs.map((input) => this.chunks(input));
		const read = async (index: number): Promise<Chunk | undefined> => {
			for (;;) {
				const { value, done } = await readers[index]!.next();
				if (done) return undefined;
				if (value.rows > 0) return this.#adapt(value);
			}
		};
		const heads: (Chunk | undefined)[] = [];
		for (let i = 0; i < readers.length; i++) heads.push(await read(i));
		for (;;) {
			let least = -1;
			for (let i = 0; i < heads.length; i++) {
				if (heads[i] && (least < 0 || this.#compare(heads[i]!, heads[i]!.rows - 1, heads[least]!, heads[least]!.rows - 1) < 0)) least = i;
			}
			if (least < 0) return;
			// Nothing that is still to come sorts before the last row of this chunk.
			const bound = heads[least]!;
			const parts: Chunk[] = [];
			for (let i = 0; i < heads.length; i++) {
				const head = heads[i];
				if (!head) continue;
				const rows = head === bound ? head.rows : this.#rowsUpTo(head, bound, i < least);
				if (rows > 0) parts.push(head.slice(0, rows));
				heads[i] = rows < head.rows ? head.slice(rows, head.rows) : await read(i);
			}
			yield* this.#merge(parts);
		}
	}

	/** Inputs give the same constants, and columns that are constant in one of them only are written out. */
	#adapt(chunk: Chunk): Chunk {
		return chunk.with(
			chunk.columns.map((column, i) => {
				const { constant } = this.header[i]!;
				return constant ? new ColumnConst(constant, chunk.rows) : column.full();
			}),
		);
	}

	#compare(a: Chunk, rowOfA: number, b: Chunk, rowOfB: number): number {
		const keys = this.#keys.of(a.columns);
		return compareAcross(
			keys.map(({ column }) => column),
			rowOfA,
			this.#keys.of(b.columns).map(({ column }) => column),
			rowOfB,
			keys,
		);
	}

	/** How many rows of a chunk come before the last row of another one. */
	#rowsUpTo(chunk: Chunk, other: Chunk, withEqual: boolean): number {
		let low = 0;
		let high = chunk.rows;
		while (low < high) {
			const middle = (low + high) >> 1;
			const order = this.#compare(chunk, middle, other, other.rows - 1);
			if (order < 0 || (withEqual && order === 0)) low = middle + 1;
			else high = middle;
		}
		return low;
	}

	async *#merge(parts: readonly Chunk[]): AsyncGenerator<Chunk, void> {
		if (parts.length === 1) {
			yield parts[0]!;
			return;
		}
		let end = 0;
		const ends = parts.map(({ rows }) => (end += rows));
		const columns = this.header.map(({ constant }, i) =>
			constant ? new ColumnConst(constant, end) : concatColumns(parts.map((part) => part.columns[i]!)),
		);
		const merging = mergeRuns(this.#keys.of(columns), ends, 0);
		let result = merging.next();
		for (; !result.done; result = merging.next()) await this.breathe();
		for (let at = 0; at < end; at += this.#blockSize) {
			const rows = result.value.subarray(at, at + this.#blockSize);
			yield new Chunk(
				columns.map((column) => column.gather(rows)),
				rows.length,
			);
		}
	}
}
