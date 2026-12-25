import { ColumnConst } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { whenReady } from "../../functions/not-ready.ts";
import { makeNullableSafe } from "../../types/index.ts";
import { Chunk, emptyChunk } from "../chunk.ts";
import type { JoinDescription, SizeLimits } from "../descriptions.ts";
import { HashJoin } from "../join/hash-join.ts";
import type { JoinProbe, JoinSide } from "../join/join.ts";
import { adaptColumn } from "../join/keys.ts";
import { PartialMergeSide } from "../join/merge-join.ts";
import { RightRows } from "../join/right-rows.ts";
import { joinedLeftHeader, mergeSorted } from "../join/sorted-merge.ts";
import { GeneratorOperator, hasTotals, type Operator } from "../operator.ts";
import type { JoinAlgorithm } from "../steps/join.ts";

/** Joins an input with a right side whose rows are all there. */
abstract class JoiningOperator extends GeneratorOperator {
	readonly name: string = "JoiningTransform";
	readonly join: JoinDescription;
	#side: JoinSide | undefined;

	/** Whether a chunk of which no row is left goes on. */
	protected readonly passesEmpty: boolean = true;

	/** Takes the right side for {@link totals}. */
	protected takeSide(side: JoinSide): void {
		this.#side = side;
	}

	constructor(header: Header, inputs: readonly Operator[], join: JoinDescription) {
		super(header, inputs);
		this.join = join;
	}

	protected async *probe(side: JoinSide): AsyncGenerator<Chunk, void> {
		this.#side = side;
		const { kind } = this.join;
		const [left] = this.inputs;
		if (side.empty && (kind === "inner" || kind === "right")) {
			// The first rows are read all the same, and can give an error.
			for await (const _ of this.chunks(left!)) break;
			return;
		}
		const probe: JoinProbe = side.probe(this.join, left!.header);
		for await (const chunk of this.chunks(left!)) {
			const { context } = chunk;
			let last: Chunk | undefined;
			for (const joined of await whenReady(() => probe.join(chunk))) {
				if (joined.rows === 0 && !this.passesEmpty) continue;
				if (last) {
					yield context ? last.withContext({ ...context, watermark: undefined }) : last;
					await this.breathe();
				}
				last = joined;
			}
			// Chunks of streams say something also if they have no rows. The watermark is for all rows, so the last ones carry it.
			if (last) yield context ? last.withContext(context) : last;
			else if (context) yield emptyChunk(this.header, context);
			await this.breathe();
		}
		yield* probe.unmatched();
	}

	/** The totals of both sides next to each other. Where a side has none, there are default values, or constants of the right side. */
	override totals(): Chunk | undefined {
		const [left, right] = this.inputs;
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
				const constant = position < 0 ? right?.header.find((column) => column.name === (sources.get(name) ?? name)) : undefined;
				if (constant?.constant) return adaptColumn(new ColumnConst(constant.constant, 1), constant.type, type);
				if (position < 0 || !useNulls || !nullable) return type.fillers(1);
				return adaptColumn(header[at]!.type.fillers(1), header[at]!.type, makeNullableSafe(header[at]!.type));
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
	/** The part that is at work now. */
	override name = "FillingRightJoinSide";
	readonly #algorithm: JoinAlgorithm;
	protected override readonly passesEmpty: boolean;
	/** The largest right side for which a hash table is made, or that is kept in memory for `partial_merge`. */
	readonly #largest: SizeLimits;

	/** `mostBytes` is how large the right side may get in memory if the join itself has no limits; for joins that can put it on disk. */
	constructor(left: Operator, right: Operator, header: Header, join: JoinDescription, algorithm: JoinAlgorithm, mostBytes = 0) {
		super(header, [left, right], join);
		this.#algorithm = algorithm;
		this.passesEmpty = algorithm !== "GraceHashJoin";
		const { limits } = join;
		this.#largest = limits.maxRows > 0 || limits.maxBytes > 0 ? limits : { ...limits, maxBytes: mostBytes };
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const side = await this.#read(this.inputs[1]!);
		this.name = "JoiningTransform";
		yield* this.probe(side);
	}

	async #read(right: Operator): Promise<HashJoin | PartialMergeSide> {
		const side = await (this.#algorithm === "JoinSwitcher" ? this.#switching(right) : this.#filled(right));
		side.totals = right.totals();
		return side;
	}

	override async readTotals(): Promise<void> {
		const [left, right] = this.inputs;
		await left!.readTotals();
		if (hasTotals(right!)) this.takeSide(await this.#read(right!));
	}

	async #filled(right: Operator): Promise<HashJoin | PartialMergeSide> {
		const side =
			this.#algorithm === "PartialMergeJoin"
				? new PartialMergeSide(this.join, right.header, this.#largest)
				: new HashJoin(this.join, right.header);
		this.heldBytes = () => side.byteSize;
		for await (const { columns, rows } of this.chunks(right)) if (!side.add(columns, rows)) break;
		return side;
	}

	/** Starts with a hash table, and sorts the right side instead when it gets too large. */
	async #switching(right: Operator): Promise<HashJoin | PartialMergeSide> {
		const { maxRows, maxBytes } = this.#largest;
		const hash = new HashJoin({ ...this.join, limits: { maxRows: 0, maxBytes: 0, overflow: "throw" } }, right.header);
		let sorted: PartialMergeSide | undefined;
		this.heldBytes = () => (sorted ?? hash).byteSize;
		for await (const { columns, rows } of this.chunks(right)) {
			if (sorted) {
				sorted.add(columns, rows);
				continue;
			}
			hash.add(columns, rows);
			if ((maxRows === 0 || hash.size <= maxRows) && (maxBytes === 0 || hash.byteSize <= maxBytes)) continue;
			sorted = new PartialMergeSide(this.join, right.header, this.#largest);
			for (const block of hash.rows.take()) sorted.add(block.columns, block.columns[0]!.size);
		}
		return sorted ?? hash;
	}
}

/** Joins two inputs that are sorted by the keys. */
export class MergeJoinOperator extends GeneratorOperator {
	readonly name = "MergeJoinTransform";
	readonly join: JoinDescription;
	readonly #limit: number;

	/** `limit` is `max_block_size`. */
	constructor(left: Operator, right: Operator, header: Header, join: JoinDescription, limit: number) {
		super(header, [left, right]);
		const { strictness } = join;
		if (strictness !== "any" && strictness !== "all") {
			const name = strictness.replace(/(?:^|_)[a-z]/g, (start) => start.slice(-1).toUpperCase());
			throw new DbError("NOT_IMPLEMENTED", `MergeJoinAlgorithm is not implemented for strictness ${name}`);
		}
		this.join = join;
		this.#limit = limit;
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const [left, right] = this.inputs as [Operator, Operator];
		const leftHeader = joinedLeftHeader(left.header, this.join);
		const [leftRows, rightRows] = [new RightRows(leftHeader), new RightRows(right.header)];
		const [leftEnds, rightEnds]: [number[], number[]] = [[], []];
		// first the right side, since its keys can leave out rows of the left one
		for await (const { columns, rows } of this.chunks(right)) {
			rightRows.add(columns, rows);
			rightEnds.push(rightRows.rows);
		}
		for await (const { columns, rows } of this.chunks(left)) {
			const adapted = columns.map((column, i) => adaptColumn(column, left.header[i]!.type, leftHeader[i]!.type));
			leftRows.add(adapted, rows);
			leftEnds.push(leftRows.rows);
		}
		const sides = [
			{ rows: leftRows, ends: leftEnds },
			{ rows: rightRows, ends: rightEnds },
		] as const;
		for (const chunk of mergeSorted(this.join, ...sides, this.#limit)) {
			yield chunk;
			await this.breathe();
		}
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
