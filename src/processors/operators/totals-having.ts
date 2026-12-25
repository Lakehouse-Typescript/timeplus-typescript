import type { AggregateFunction } from "../../aggregates/aggregate-function.ts";
import { type Column, ColumnAggregateState } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { CompiledActions } from "../../interpreter/actions.ts";
import { finalizeStates, functionsOf } from "../aggregator.ts";
import { Chunk } from "../chunk.ts";
import { constantCondition, rowFilter } from "../filter.ts";
import { keepsValues, takenBytes } from "../memory.ts";
import { type Operator, Transform } from "../operator.ts";
import type { TotalsHavingOptions } from "../steps/aggregating.ts";

/** `totals_mode` */
export type TotalsMode = "before_having" | "after_having_inclusive" | "after_having_exclusive" | "after_having_auto";

/** `WITH TOTALS`: puts the states of all groups together, turns states into results and applies `HAVING`. */
export class TotalsHavingTransform extends Transform {
	readonly name = "TotalsHavingTransform";
	readonly #options: TotalsHavingOptions;
	/** The aggregate function of each column of the input. */
	readonly #functions: readonly (AggregateFunction | undefined)[];
	/** The state of all rows for each column that has states. */
	readonly #states: readonly unknown[];
	readonly #actions: CompiledActions | undefined;
	/** Position of the condition after {@link #actions}. */
	readonly #condition: number;
	#overflow: Chunk | undefined;
	#keys = 0;
	#passed = 0;
	#totals: Chunk | undefined;
	/** Bytes of the values that {@link #states} have. */
	#bytes = 0;

	constructor(input: Operator, header: Header, options: TotalsHavingOptions) {
		super(header, input);
		this.#options = options;
		this.heldBytes = () => takenBytes(this.#bytes);
		this.#functions = functionsOf(input.header, options.aggregates);
		this.#states = this.#functions.map((call) => call?.create());
		const { actions, filterColumn = "", final } = options;
		if (actions) {
			const finalized = input.header.map((column, i) => {
				const call = final ? this.#functions[i] : undefined;
				return call ? { name: column.name, type: call.resultType } : column;
			});
			this.#actions = new CompiledActions(actions, finalized);
		}
		const names = this.#actions?.header ?? input.header;
		this.#condition = filterColumn ? names.findIndex(({ name }) => name === filterColumn) : -1;
	}

	protected transform(chunk: Chunk): Chunk | undefined {
		if (this.#options.overflowRow && chunk.context?.overflow) {
			this.#overflow = chunk;
			return undefined;
		}
		if (chunk.rows === 0) return chunk.context ? chunk.with([...chunk.columns]) : undefined;
		const finalized = this.#options.final ? finalizeStates(chunk.columns, this.#functions) : chunk.columns;
		if (this.pace?.limitsMemory) this.#countValues(finalized);
		const plain = chunk.withContext({ overflow: undefined });
		if (this.#condition < 0) {
			this.#keys += chunk.rows;
			this.#add(chunk);
			this.#passed += chunk.rows;
			return plain.with(finalized);
		}
		const { columns, rows } = this.#run(finalized, chunk.rows);
		this.#keys += chunk.rows;
		if (rows !== chunk.rows) throw new DbError("ILLEGAL_COLUMN", "Having clause cannot contain arrayJoin");
		const condition = columns[this.#condition]!;
		const kept = this.#withoutCondition(columns);
		const known = constantCondition(condition);
		const beforeHaving = this.#options.mode === "before_having";
		if (known === true) {
			this.#add(chunk);
			return plain.with(kept);
		}
		if (known === false) {
			if (beforeHaving) this.#add(chunk);
			return undefined;
		}
		const { mask, count } = rowFilter(condition);
		this.#add(chunk, beforeHaving ? undefined : mask);
		if (count === 0) return undefined;
		this.#passed += count;
		return plain.with(
			kept.map((column) => column.filter(mask, count)),
			count,
		);
	}

	/** The states of all rows have the values of all groups. */
	#countValues(results: readonly Column[]): void {
		for (const [i, call] of this.#functions.entries()) if (call && keepsValues(call)) this.#bytes += results[i]!.byteSize();
	}

	#run(columns: readonly Column[], rows: number): { columns: readonly Column[]; rows: number } {
		return this.#actions ? this.#actions.run(columns, rows) : { columns, rows };
	}

	#withoutCondition(columns: readonly Column[]): readonly Column[] {
		return this.#actions && this.#options.removeFilter ? columns.filter((_, i) => i !== this.#condition) : columns;
	}

	#add(chunk: Chunk, mask?: Uint8Array): void {
		for (const [i, call] of this.#functions.entries()) {
			const column = chunk.columns[i]!.full();
			if (!call || !(column instanceof ColumnAggregateState)) continue;
			const total = this.#states[i];
			column.states.forEach(({ state }, row) => {
				if (mask?.[row] !== 0) call.merge(total, state);
			});
		}
	}

	override totals(): Chunk | undefined {
		this.#totals ??= this.#prepareTotals();
		return this.#totals;
	}

	#prepareTotals(): Chunk {
		const { mode, autoThreshold } = this.#options;
		if (this.#overflow) {
			const enough = mode === "after_having_auto" && this.#passed / this.#keys >= autoThreshold;
			if (mode === "before_having" || mode === "after_having_inclusive" || enough) this.#add(this.#overflow);
		}
		const values = this.#functions.map((call, i): Column => {
			if (!call) return this.input.header[i]!.type.defaults(1);
			const builder = call.resultType.builder(1);
			call.result(this.#states[i], builder);
			return builder.finish();
		});
		if (!this.#actions) return new Chunk(values, 1);
		const { columns, rows } = this.#run(values, 1);
		return new Chunk(this.#withoutCondition(columns), rows);
	}
}
