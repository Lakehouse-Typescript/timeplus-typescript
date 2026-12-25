import { type Column, ColumnConst } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { type ActionNode, type ActionsDag, CompiledActions } from "../../interpreter/actions.ts";
import { loadMemories, saveMemories } from "../../streaming/function-memory.ts";
import { sourcesOf, untouchedSources } from "../any-order.ts";
import type { Chunk } from "../chunk.ts";
import { constantCondition, rowFilter } from "../filter.ts";
import type { Next, Operator } from "../operator.ts";
import { ColumnSet } from "../sets.ts";
import { StatefulTransform } from "../stateful-transform.ts";
import { filteredHeader } from "../steps/expression.ts";

/** Runs expressions. They have a state if some of the functions are stateful. */
abstract class ComputingTransform extends StatefulTransform {
	protected readonly actions: CompiledActions;
	readonly dag: ActionsDag;
	readonly #remembers: boolean;

	constructor(header: Header, input: Operator, dag: ActionsDag, actions: CompiledActions) {
		super(header, input);
		this.dag = dag;
		this.actions = actions;
		// Lambdas that a step before has made have no column without rows.
		if (!input.header.some(({ type }) => type.id === "function")) actions.check(input.header);
		this.#remembers = actions.memories.length > 0;
	}

	override get hasState(): boolean {
		return this.#remembers;
	}

	override allowAnyOrder(columns: ReadonlySet<string>): void {
		const sources = sourcesOf(this.dag, columns);
		if (sources) this.input.allowAnyOrder(sources);
	}

	/** The column that decides which rows stay. */
	protected get condition(): string | undefined {
		return undefined;
	}

	override allowLate(columns: ReadonlySet<string>): void {
		this.input.allowLate(untouchedSources(this.dag, columns, this.condition));
	}

	protected save(output: ByteWriter): void {
		saveMemories(output, this.actions.memories);
	}

	protected load(input: ByteReader): void {
		loadMemories(input, this.actions.memories);
	}
}

/** Computes columns. */
export class ExpressionTransform extends ComputingTransform {
	readonly name = "ExpressionTransform";
	#totals: Chunk | undefined;

	constructor(input: Operator, actions: ActionsDag) {
		const compiled = new CompiledActions(actions, input.header);
		super(compiled.header, input, actions, compiled);
	}

	protected compute(chunk: Chunk): Chunk {
		const { columns, rows } = this.actions.run(chunk.columns, chunk.rows);
		return chunk.with(columns, rows);
	}

	override totals(): Chunk | undefined {
		const totals = this.input.totals();
		if (totals) this.#totals ??= this.compute(totals);
		return this.#totals;
	}

	override extremes(): Chunk | undefined {
		const extremes = this.input.extremes();
		return extremes && this.compute(extremes);
	}
}

/** Computes columns and keeps the rows where one of them is not 0. */
export class FilterTransform extends ComputingTransform {
	readonly name = "FilterTransform";
	readonly filter: { readonly column: string; readonly remove: boolean; readonly streaming: boolean };
	/** Position of the condition among the computed columns. */
	readonly #position: number;
	readonly #remove: boolean;
	readonly #streaming: boolean;
	readonly #condition: boolean | undefined;
	/** The set of `column in (…)`, if that is the whole condition. */
	readonly #set: ColumnSet | undefined;
	#started = false;

	constructor(input: Operator, actions: ActionsDag, filterColumn: string, removeFilter: boolean, streaming: boolean) {
		const compiled = new CompiledActions(actions, input.header);
		super(filteredHeader(compiled.header, filterColumn, removeFilter), input, actions, compiled);
		this.#position = compiled.header.findIndex(({ name }) => name === filterColumn);
		this.filter = { column: filterColumn, remove: removeFilter, streaming };
		this.#remove = removeFilter;
		this.#streaming = streaming;
		const { type, constant } = compiled.header[this.#position]!;
		this.#condition = constant ? constantCondition(new ColumnConst(constant, 1)) : constantCondition(type.createColumn());
		this.#set = setOfCondition(actions.find(filterColumn));
	}

	protected override get condition(): string {
		return this.filter.column;
	}

	override next(): Next {
		if (!this.#started) {
			this.#started = true;
			if (!this.#streaming && (this.#condition === false || (this.#set?.set.ready && this.#set.set.size === 0))) this.stopAtStart();
		}
		return super.next();
	}

	protected compute(chunk: Chunk): Chunk | undefined {
		const { columns, rows } = this.actions.run(chunk.columns, chunk.rows);
		const known = this.#condition ?? constantCondition(columns[this.#position]!);
		if (known) return this.#result(chunk, columns, rows);
		if (known === false) {
			// The value of a constant does not change with the next chunk.
			if (!this.#streaming) this.stop();
			return this.#empty(chunk, columns);
		}
		const { mask, count } = rowFilter(columns[this.#position]!);
		if (count === 0) return this.#empty(chunk, columns);
		const { type } = this.actions.header[this.#position]!;
		const kept = columns.map((column, i) => {
			if (i === this.#position) return new ColumnConst(type.columnOf([1]), count);
			return count === rows ? column : column.filter(mask, count);
		});
		return this.#result(chunk, kept, count);
	}

	#empty(chunk: Chunk, columns: readonly Column[]): Chunk | undefined {
		if (!this.#streaming && !chunk.context) return undefined;
		return this.#result(
			chunk,
			columns.map((column) => column.slice(0, 0)),
			0,
		);
	}

	#result(chunk: Chunk, columns: Column[], rows: number): Chunk | undefined {
		if (this.#remove) columns.splice(this.#position, 1);
		// Without rows and columns there is nothing that could go on.
		if (rows === 0 && columns.length === 0 && !this.#streaming && !chunk.context) return undefined;
		return chunk.with(columns, rows);
	}

	/** Totals are not filtered. */
	override totals(): Chunk | undefined {
		return this.#onlyComputed(this.input.totals());
	}

	override extremes(): Chunk | undefined {
		return this.#onlyComputed(this.input.extremes());
	}

	#onlyComputed(chunk: Chunk | undefined): Chunk | undefined {
		if (!chunk) return undefined;
		const { columns, rows } = this.actions.run(chunk.columns, chunk.rows);
		return this.#result(chunk, columns, rows);
	}
}

/** The set, if a condition is just `x in set`. There are no rows if the set turns out to be empty. */
function setOfCondition(node: ActionNode | undefined): ColumnSet | undefined {
	if (node?.function?.name !== "in" && node?.function?.name !== "global_in") return undefined;
	const set = node.children[1]?.constant;
	return set instanceof ColumnSet ? set : undefined;
}
