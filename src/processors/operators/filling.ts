import { type Column, type ColumnBuilder, concatColumns, type Value } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { CompiledActions } from "../../interpreter/actions.ts";
import { type DataType, isNullable } from "../../types/index.ts";
import { Chunk } from "../chunk.ts";
import type { SortColumn, SortDescription } from "../descriptions.ts";
import { FillColumn, type FillValue, isLess } from "../filling/fill-column.ts";
import { FillingRow } from "../filling/filling-row.ts";
import { GeneratorOperator, type Operator } from "../operator.ts";
import type { InterpolateDescription } from "../steps/sorting.ts";

/** A chunk is given when it has as many rows. */
const FULL = 1 << 16;

/** Where the rows that are added take the values of a column from. */
type Role = "fill" | "interpolate" | "prefix" | "other";

function invalid(message: string): never {
	throw new DbError("INVALID_WITH_FILL_EXPRESSION", message);
}

function positionOf(header: Header, name: string): number {
	const position = header.findIndex((column) => column.name === name);
	if (position < 0) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block`);
	return position;
}

/** Computes the columns of `INTERPOLATE` from the row before. */
class Interpolation {
	/** For each input of the actions: the position of its column. */
	readonly inputs: readonly number[];
	/** For each result: the position of its column. */
	readonly outputs: readonly number[];
	readonly #actions: CompiledActions;

	constructor(header: Header, { actions, inputs, outputs }: InterpolateDescription) {
		const columns = [...inputs].map(([input, column]) => ({ input, position: positionOf(header, column) }));
		this.inputs = columns.map(({ position }) => position);
		this.outputs = outputs.map((name) => positionOf(header, name));
		this.#actions = new CompiledActions(
			actions,
			columns.map(({ input, position }) => ({ name: input, type: header[position]!.type })),
		);
	}

	/** All columns have one row. */
	run(before: readonly Column[]): Column[] {
		return this.#actions.run(before, 1).columns.slice(0, this.outputs.length);
	}
}

/**
 * The rows of the next chunk: some of the input, and between them rows that are added. Which row comes where is noted down first, and
 * the columns are put together at the end.
 */
class FilledRows {
	readonly #header: Header;
	readonly #roles: readonly Role[];
	readonly #fillPositions: readonly number[];
	readonly #interpolation: Interpolation | undefined;
	#input: readonly Column[];
	#inputRows = 0;
	/** Added values of the columns that have some of their own. */
	#builders: (ColumnBuilder | undefined)[] = [];
	#added = 0;
	/** For each row: its number in the input, or that of the added row, less 1 and negated. */
	#rows = new Int32Array(1024);
	#count = 0;
	/** For each added row: the row of the input that it belongs to, or -1 if that is the last one of the chunk before. */
	#owners = new Int32Array(1024);
	/** The last row of the chunk before, with the columns in front of the filled ones. Undefined if there was none. */
	#prefix: readonly Column[] | undefined;
	/** The columns that `INTERPOLATE` reads, in the row that came last. */
	#before: readonly (() => Column)[];

	constructor(header: Header, roles: readonly Role[], fillPositions: readonly number[], interpolation: Interpolation | undefined) {
		this.#header = header;
		this.#roles = roles;
		this.#fillPositions = fillPositions;
		this.#interpolation = interpolation;
		this.#input = header.map(({ type }) => type.createColumn());
		this.#before = interpolation?.inputs.map((position) => () => this.#header[position]!.type.columnOf([this.#default(position)])) ?? [];
		this.#start();
	}

	#default(position: number): Value {
		return this.#header[position]!.type.fillers(1).get(0);
	}

	#start(): void {
		this.#builders = this.#roles.map((role, i) =>
			role === "fill" || role === "interpolate" ? this.#header[i]!.type.builder(16) : undefined,
		);
		this.#added = 0;
		this.#count = 0;
	}

	get isFull(): boolean {
		return this.#count >= FULL;
	}

	/** Goes on with the next chunk of the input. {@link finish} has to come before. */
	take(columns: readonly Column[], rows: number): void {
		const last = this.#inputRows - 1;
		if (last >= 0) this.#prefix = this.#input.map((column, i) => column.slice(last, this.#roles[i] === "prefix" ? last + 1 : last));
		this.#input = columns;
		this.#inputRows = rows;
	}

	#append(row: number): void {
		if (this.#count === this.#rows.length) {
			const rows = new Int32Array(2 * this.#count);
			rows.set(this.#rows);
			this.#rows = rows;
		}
		this.#rows[this.#count++] = row;
	}

	addInput(row: number): void {
		this.#append(row);
		if (!this.#interpolation || this.#interpolation.inputs.length === 0) return;
		const input = this.#input;
		this.#before = this.#interpolation.inputs.map((position) => () => input[position]!.slice(row, row + 1));
	}

	/** Adds a row. `owner` is the row of the input whose values in front of the filled columns it has, or -1. */
	add(values: readonly FillValue[], owner: number): void {
		for (const [i, position] of this.#fillPositions.entries()) {
			const builder = this.#builders[position]!;
			const value = values[i];
			if (value === undefined) builder.appendDefault();
			else builder.append(value);
		}
		if (this.#interpolation) this.#interpolate(this.#interpolation, values, owner);
		if (this.#added === this.#owners.length) {
			const owners = new Int32Array(2 * this.#added);
			owners.set(this.#owners);
			this.#owners = owners;
		}
		this.#owners[this.#added] = owner;
		this.#append(-1 - this.#added++);
	}

	#interpolate(interpolation: Interpolation, values: readonly FillValue[], owner: number): void {
		const results = interpolation.run(this.#before.map((column) => column()));
		const byPosition = new Map<number, Column>();
		results.forEach((column, i) => {
			const position = interpolation.outputs[i]!;
			this.#builders[position]!.appendFrom(column.full(), 0);
			byPosition.set(position, column.full());
		});
		const kept = values.slice();
		const [input, prefix] = [this.#input, this.#prefix];
		this.#before = interpolation.inputs.map((position) => () => {
			const known = byPosition.get(position);
			if (known) return known;
			const role = this.#roles[position]!;
			if (role === "prefix" && owner >= 0) return input[position]!.slice(owner, owner + 1);
			if (role === "prefix" && prefix) return prefix[position]!;
			const builder = this.#header[position]!.type.builder(1);
			const value = role === "fill" ? kept[this.#fillPositions.indexOf(position)] : undefined;
			if (value === undefined) builder.appendDefault();
			else builder.append(value);
			return builder.finish();
		});
	}

	/** Gives the rows so far, with the context of `source`. */
	finish(source?: Chunk): Chunk | undefined {
		const count = this.#count;
		if (count === 0) return undefined;
		const rows = this.#rows.subarray(0, count);
		const columns = this.#added === 0 ? this.#input.map((column) => column.gather(new Uint32Array(rows))) : this.#combine(rows);
		this.#start();
		return source ? source.with(columns, count) : new Chunk(columns, count);
	}

	#combine(rows: Int32Array): Column[] {
		const inputRows = this.#inputRows;
		// Behind the rows of the input there is one with defaults and one for the prefix, or the values of the added rows.
		const [own, defaults, prefixes] = [new Uint32Array(rows.length), new Uint32Array(rows.length), new Uint32Array(rows.length)];
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			own[i] = row >= 0 ? row : inputRows - 1 - row;
			defaults[i] = row >= 0 ? row : inputRows;
			const owner = row >= 0 ? row : this.#owners[-1 - row]!;
			prefixes[i] = owner >= 0 ? owner : inputRows;
		}
		return this.#input.map((column, i) => {
			const role = this.#roles[i]!;
			const builder = this.#builders[i];
			if (builder) return concatColumns([column, builder.finish()]).gather(own);
			const { type } = this.#header[i]!;
			const extra = (role === "prefix" && this.#prefix?.[i]) || type.fillers(1);
			return concatColumns([column, extra]).gather(role === "prefix" ? prefixes : defaults);
		});
	}
}

/** `ORDER BY … WITH FILL`: adds rows where the values of columns leave gaps. */
export class FillingTransform extends GeneratorOperator {
	readonly name = "FillingTransform";
	override readonly isNamedInErrors = false;
	readonly #input: Operator;
	readonly #columns: readonly FillColumn[];
	readonly #fillPositions: readonly number[];
	/** Columns of `ORDER BY` in front of the first one with `WITH FILL`: each group of rows with the same values is filled on its own. */
	readonly #prefix: readonly { readonly position: number; readonly column: SortColumn }[];
	readonly #row: FillingRow;
	/** The row of the input that comes next. */
	readonly #goal: FillingRow;
	readonly #rows: FilledRows;
	/** {@link #row} is among the rows that were given. */
	#isAdded = false;

	constructor(
		input: Operator,
		header: Header,
		order: SortDescription,
		fill: SortDescription,
		interpolate: InterpolateDescription | undefined,
		bySortingPrefix: boolean,
	) {
		super(header, [input]);
		this.#input = input;
		const from = input.header;
		const results = new Set(interpolate?.outputs);
		const typeOf = (position: number): DataType => {
			const { type } = header[position]!;
			return isNullable(type) ? type.nested : type;
		};
		this.#fillPositions = fill.map(({ name }) => {
			if (results.has(name)) {
				invalid(`Column '${name}' is participating in ORDER BY ... WITH FILL expression and can't be INTERPOLATE output`);
			}
			return positionOf(from, name);
		});
		this.#columns = fill.map((column, i) => new FillColumn(typeOf(this.#fillPositions[i]!), column));
		const names = new Set<string>();
		const sorted = order.filter(({ name }) => {
			const isFirst = !names.has(name) && from.some((column) => column.name === name);
			names.add(name);
			return isFirst;
		});
		const plain = new Set(sorted.filter((column) => !column.fill).map(({ name }) => positionOf(from, name)));
		this.#fillPositions.forEach((position, i) => {
			if (this.#fillPositions.indexOf(position) !== i) {
				invalid("Multiple WITH FILL for identical expressions is not supported in ORDER BY");
			}
			if (plain.has(position)) invalid("ORDER BY containing the same expression with and without WITH FILL modifier is not supported");
		});
		const first = sorted.findIndex(({ name }) => name === fill[0]!.name);
		this.#prefix = bySortingPrefix
			? sorted.slice(0, first < 0 ? sorted.length : first).map((column) => ({ position: positionOf(from, column.name), column }))
			: [];
		const interpolation = interpolate && new Interpolation(from, interpolate);
		const roles: Role[] = from.map((_, position) => {
			if (this.#fillPositions.includes(position)) return "fill";
			if (interpolation?.outputs.includes(position)) return "interpolate";
			return this.#prefix.some((column) => column.position === position) ? "prefix" : "other";
		});
		for (const { position } of this.#prefix) {
			if (interpolation?.outputs.includes(position)) {
				const what = "The same column in ORDER BY before WITH FILL (sorting prefix) and INTERPOLATE is not allowed.";
				invalid(`${what} Column: ${from[position]!.name}`);
			}
		}
		this.#row = new FillingRow(this.#columns);
		this.#goal = new FillingRow(this.#columns);
		this.#rows = new FilledRows(from, roles, this.#fillPositions, interpolation);
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		/** The columns of {@link #prefix} in the last chunk, and its last row. */
		let last: { readonly columns: readonly Column[]; readonly row: number } | undefined;
		for await (const chunk of this.chunks(this.#input)) {
			if (chunk.rows === 0) {
				if (chunk.context) yield chunk;
				continue;
			}
			const columns = chunk.columns.map((column) => column.full());
			this.#rows.take(columns, chunk.rows);
			const fill = this.#fillPositions.map((position) => columns[position]!);
			const prefix = this.#prefix.map(({ position }) => columns[position]!);
			let isNew = !last || this.#differs(prefix, 0, last.columns, last.row);
			for (let start = 0; start < chunk.rows; ) {
				const end = this.#groupEnd(prefix, start, chunk.rows);
				if (last && isNew) yield* this.#fillRest(start - 1);
				yield* this.#fillGroup(fill, start, end, isNew);
				last = { columns: prefix, row: end - 1 };
				isNew = true;
				start = end;
				await this.breathe();
			}
			const result = this.#rows.finish(chunk);
			if (result) yield result;
		}
		if (!last) {
			this.#row.startAt(0);
			this.#isAdded = false;
		}
		this.#rows.take(
			this.#input.header.map(({ type }) => type.createColumn()),
			0,
		);
		yield* this.#fillRest(-1);
		const result = this.#rows.finish();
		if (result) yield result;
	}

	#differs(columns: readonly Column[], row: number, others: readonly Column[], other: number): boolean {
		return this.#prefix.some(({ column }, i) => columns[i]!.compare(row, others[i]!, other, column.nullsDirection) !== 0);
	}

	#groupEnd(prefix: readonly Column[], start: number, end: number): number {
		if (prefix.length === 0) return end;
		let row = start + 1;
		while (row < end && !this.#differs(prefix, row, prefix, row - 1)) row++;
		return row;
	}

	#add(owner: number): void {
		this.#rows.add(this.#row.values, owner);
		this.#isAdded = true;
	}

	*#give(): Generator<Chunk, void> {
		const result = this.#rows.finish();
		if (result) yield result;
	}

	/** Adds the rows behind the last one of a group. `owner` is that row, or -1 if it was in the chunk before. */
	*#fillRest(owner: number): Generator<Chunk, void> {
		const [row, goal] = [this.#row, this.#goal];
		const isFirstMissing = (goal.isBefore(row) && !this.#isAdded) || (goal.isNull && !row.isNull);
		goal.values.fill(undefined);
		if (!row.hasBounds || !row.isWithinBounds) return;
		if (isFirstMissing) this.#add(owner);
		row.isChanged = false;
		while (row.next(goal)) {
			this.#add(owner);
			if (this.#rows.isFull) yield* this.#give();
		}
		if (row.isChanged) this.#isAdded = false;
	}

	/** Gives the rows of a group, or the part of it that is in this chunk, and those between them. */
	*#fillGroup(fill: readonly Column[], start: number, end: number, isNew: boolean): Generator<Chunk, void> {
		const [row, goal, columns] = [this.#row, this.#goal, this.#columns];
		if (isNew) {
			for (const [i, column] of columns.entries()) {
				const value = column.read(fill[i]!, start);
				if (column.from !== undefined && !Object.is(value, column.from)) {
					row.startAt(i);
					this.#isAdded = false;
					if (isLess(column.from, value, column.direction)) this.#add(start);
					break;
				}
				row.set(i, value);
			}
		}
		const hasStaleness = columns.some((column) => column.hasStaleness);
		if (hasStaleness) row.bindTo(fill, start);
		for (let at = start; at < end; at++) {
			const isFirstMissing = goal.isBefore(row);
			for (let i = 0; i < columns.length; i++) goal.values[i] = columns[i]!.read(fill[i]!, at);
			if (isFirstMissing && row.isBefore(goal) && row.isWithinBounds) this.#add(at);
			row.isChanged = false;
			while (row.next(goal)) {
				this.#add(at);
				row.isChanged = false;
				if (this.#rows.isFull) yield* this.#give();
			}
			if (hasStaleness) {
				row.bindTo(fill, at);
				while (row.jump(goal)) {
					do {
						this.#add(at);
						row.isChanged = false;
						if (this.#rows.isFull) yield* this.#give();
					} while (row.next(goal));
				}
			}
			if (row.isChanged) this.#isAdded = false;
			this.#rows.addInput(at);
			if (this.#rows.isFull) yield* this.#give();
		}
	}
}
