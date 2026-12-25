import type { Header } from "../../common/block.ts";
import { makeNullableSafe } from "../../types/index.ts";
import { Chunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";
import { HashJoin } from "../join/hash-join.ts";
import { type JoinProbe, type JoinSide } from "../join/join.ts";
import { adaptColumn } from "../join/keys.ts";
import { GeneratorOperator, type Operator } from "../operator.ts";

/** Joins an input with a right side whose rows are all there. */
abstract class JoiningOperator extends GeneratorOperator {
	readonly name = "JoiningTransform";
	readonly join: JoinDescription;
	#side: JoinSide | undefined;

	constructor(header: Header, inputs: readonly Operator[], join: JoinDescription) {
		super(header, inputs);
		this.join = join;
	}

	protected async *probe(side: JoinSide): AsyncGenerator<Chunk, void> {
		this.#side = side;
		const { kind } = this.join;
		if (side.empty && (kind === "inner" || kind === "right" || kind === "cross" || kind === "comma")) return;
		const [left] = this.inputs;
		const probe: JoinProbe = side.probe(this.join, left!.header);
		for await (const chunk of this.chunks(left!)) {
			for (const joined of probe.join(chunk)) {
				yield joined;
				await this.breathe();
			}
		}
		yield* probe.unmatched();
	}

	/** The totals of both sides next to each other. Where a side has none, there are default values. */
	override totals(): Chunk | undefined {
		const [left] = this.inputs;
		const leftTotals = left!.totals();
		const rightTotals = this.#side?.totals;
		if (!leftTotals && !rightTotals) return undefined;
		const { kind, useNulls, addedColumns, rightKeysFromLeft } = this.join;
		const rightHeader = this.#side?.totalsHeader ?? [];
		const sources = new Map([...addedColumns.map(({ name, source }) => [name, source ?? name] as const)]);
		for (const { name } of rightKeysFromLeft) sources.set(name, name);
		const columns = this.header.map(({ name, type }) => {
			const position = left!.header.findIndex((column) => column.name === name);
			const [totals, header, at, nullable] =
				position >= 0
					? [leftTotals, left!.header, position, kind === "right" || kind === "full"]
					: [
							rightTotals,
							rightHeader,
							rightHeader.findIndex((column) => column.name === sources.get(name)),
							kind === "left" || kind === "full",
						];
			if (!totals || at < 0 || totals.rows === 0) {
				if (position < 0 || !useNulls || !nullable) return type.defaults(1);
				return adaptColumn(header[at]!.type.defaults(1), header[at]!.type, makeNullableSafe(header[at]!.type));
			}
			return adaptColumn(totals.columns[at]!.slice(0, 1), header[at]!.type, type);
		});
		return new Chunk(columns, 1);
	}

	override extremes(): Chunk | undefined {
		return undefined;
	}
}

/** Reads the right side first and then joins the left one with it. */
export class JoinOperator extends JoiningOperator {
	constructor(left: Operator, right: Operator, header: Header, join: JoinDescription) {
		super(header, [left, right], join);
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const [, right] = this.inputs;
		const side = new HashJoin(this.join, right!.header);
		for await (const { columns, rows } of this.chunks(right!)) if (!side.add(columns, rows)) break;
		side.totals = right!.totals();
		yield* this.probe(side);
	}
}

/** Joins with a right side that was there before the query. */
export class FilledJoinTransform extends JoiningOperator {
	readonly #right: JoinSide;

	constructor(input: Operator, header: Header, right: JoinSide, join: JoinDescription) {
		super(header, [input], join);
		this.#right = right;
	}

	protected run(): AsyncGenerator<Chunk, void> {
		return this.probe(this.#right);
	}
}
