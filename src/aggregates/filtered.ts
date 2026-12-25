import { type Column, type ColumnBuilder, ColumnNullable, type ColumnVector, type NullableBuilder, type Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { type DataType, NullableType } from "../types/index.ts";
import { type AggregateFunction, type GroupedStates, mergeSaved, restoreState, saveStates } from "./aggregate-function.ts";
import { alignedBytes, writePicked } from "./numbers.ts";
import { stateKeyOf } from "./state-types.ts";
import { countOnes } from "./sums.ts";
import {
	BoundAggregate,
	bindAdd,
	bindNegate,
	cannotNegate,
	checkNoneRemoved,
	grown,
	type MaskedStates,
	type NullOptions,
	nestedGroups,
	type RowStep,
} from "./support.ts";

/** What is known about rows that were not left out: nothing, that there were some, or how many. */
type Presence = "none" | "flag" | "counter";

export interface FilterOptions {
	readonly name: string;
	readonly argumentTypes: readonly DataType[];
	readonly parameters: readonly Value[];
	/** The last argument is a condition, and rows where it is 0 or null are left out. */
	readonly condition: boolean;
	/** The result is null if no row was let through. */
	readonly nullableResult: boolean;
	/** States say whether there were rows even if the result cannot be null. */
	readonly writesPresence: boolean;
	/** Counts rows in place of a flag, for changelogs. */
	readonly counts?: boolean;
	/** Cannot take single rows out again, only a block in one group. */
	readonly onlyAdds?: boolean;
}

/** State of a function whose result can be null. Other functions have the state of the function inside. */
interface PresentState<S> {
	/** How many rows were let in, or just 1. */
	present: number;
	nested: S;
}

/** Hands on only the rows without nulls whose condition is true: the combinators `_if` and `_null`. */
export class FilteredFunction<S> extends BoundAggregate<S | PresentState<S>> {
	readonly resultType: DataType;
	readonly nested: AggregateFunction<S>;
	readonly condition: boolean;
	readonly presence: Presence;
	readonly #writesPresence: boolean;
	readonly onlyAdds: boolean;

	constructor(nested: AggregateFunction<S>, options: FilterOptions) {
		super(options.name, options.argumentTypes, options.parameters);
		this.nested = nested;
		this.condition = options.condition;
		this.resultType = options.nullableResult ? new NullableType(nested.resultType) : nested.resultType;
		this.presence = options.nullableResult ? (options.counts ? "counter" : "flag") : "none";
		this.#writesPresence = options.writesPresence;
		this.countsRows = options.counts === true;
		this.onlyAdds = options.onlyAdds === true;
		if (!nested.negate) delete this.negate;
	}

	readonly countsRows: boolean;

	get negatesOnlyBlocks(): boolean {
		return this.condition;
	}

	override get stateKey(): string {
		if (!this.condition || this.presence !== "none" || this.#writesPresence) return super.stateKey;
		return stateKeyOf(this.nested as AggregateFunction);
	}

	/** `_if` with nullable arguments: a null condition is false, and it does not make the result null. */
	override withNulls({ argumentTypes, parameters, defaultWhenEmpty }: NullOptions): AggregateFunction | undefined {
		if (!this.condition) return undefined;
		const nullableResult =
			!defaultWhenEmpty && this.resultType.canBeNullable && argumentTypes.slice(0, -1).some((type) => type.id === "nullable");
		return new FilteredFunction(this.nested, {
			name: this.name,
			argumentTypes,
			parameters,
			condition: true,
			nullableResult,
			writesPresence: nullableResult || defaultWhenEmpty,
			onlyAdds: true,
		}) as AggregateFunction;
	}

	#wrap(nested: S, present: number): S | PresentState<S> {
		return this.presence === "none" ? nested : { present, nested };
	}

	#unwrap(state: S | PresentState<S>): S {
		return this.presence === "none" ? (state as S) : (state as PresentState<S>).nested;
	}

	create(): S | PresentState<S> {
		return this.#wrap(this.nested.create(), 0);
	}

	/** The columns that the function inside gets. */
	innerColumns(args: readonly Column[]): Column[] {
		const inner = args.map((column) => (column instanceof ColumnNullable ? column.nested : column));
		if (this.condition) inner.pop();
		return inner;
	}

	/** Bytes that say which of the rows `[start, end)` are let through, or `undefined` if all are. */
	mask(args: readonly Column[], start: number, end: number): Uint8Array | undefined {
		let mask: Uint8Array | undefined;
		const count = end - start;
		if (this.condition) {
			const last = args[args.length - 1]!;
			const flags = ((last instanceof ColumnNullable ? last.nested : last) as ColumnVector).data as Uint8Array;
			mask = new Uint8Array(count);
			for (let i = 0; i < count; i++) mask[i] = (flags[start + i]! + 255) >> 8;
		}
		for (const column of args) {
			if (!(column instanceof ColumnNullable)) continue;
			const { nulls } = column;
			if (!mask) mask = new Uint8Array(count).fill(1);
			for (let i = 0; i < count; i++) mask[i]! &= (256 - nulls[start + i]!) >> 8;
		}
		return mask;
	}

	#bindWith(args: readonly Column[], step: RowStep<S>, change: number): RowStep<S | PresentState<S>> {
		const nulls: Uint8Array[] = [];
		for (const column of args) if (column instanceof ColumnNullable) nulls.push(column.nulls);
		const last = args[args.length - 1]!;
		const flags = this.condition ? (((last instanceof ColumnNullable ? last.nested : last) as ColumnVector).data as Uint8Array) : undefined;
		const { presence } = this;
		return (state, row) => {
			if (flags && flags[row] === 0) return;
			for (let i = 0; i < nulls.length; i++) if (nulls[i]![row] !== 0) return;
			if (presence === "none") {
				step(state as S, row);
				return;
			}
			const present = state as PresentState<S>;
			if (presence === "flag") present.present = 1;
			else present.present = (present.present + change) >>> 0;
			step(present.nested, row);
		};
	}

	bind(args: readonly Column[]): RowStep<S | PresentState<S>> {
		return this.#bindWith(args, bindAdd(this.nested, this.innerColumns(args)), 1);
	}

	override bindNegate(args: readonly Column[]): RowStep<S | PresentState<S>> {
		if (this.onlyAdds) return () => cannotNegate(this.name);
		return this.#bindWith(args, bindNegate(this.nested, this.innerColumns(args)), -1);
	}

	merge(state: S | PresentState<S>, other: S | PresentState<S>): void {
		if (this.presence === "none") {
			this.nested.merge(state as S, other as S);
			return;
		}
		const to = state as PresentState<S>;
		const from = other as PresentState<S>;
		if (this.presence === "flag") to.present |= from.present;
		else to.present = (to.present + from.present) >>> 0;
		this.nested.merge(to.nested, from.nested);
	}

	result(state: S | PresentState<S>, output: ColumnBuilder): void {
		if (this.presence === "none") {
			this.nested.result(state as S, output);
			return;
		}
		const { present, nested } = state as PresentState<S>;
		if (present === 0) output.appendDefault();
		else {
			const nullable = output as NullableBuilder;
			this.nested.result(nested, nullable.nested);
			nullable.commit(false);
		}
	}

	serialize(state: S | PresentState<S>, output: ByteWriter): void {
		const present = this.presence === "none" ? 1 : (state as PresentState<S>).present;
		if (this.#writesPresence) {
			if (this.countsRows) output.u32(present);
			else output.u8(present);
		}
		if (present !== 0) this.nested.serialize(this.#unwrap(state), output);
	}

	deserialize(input: ByteReader): S | PresentState<S> {
		const present = this.#writesPresence ? (this.countsRows ? input.u32() : input.u8()) : this.countsRows ? 0 : 1;
		return this.#wrap(present !== 0 ? this.nested.deserialize(input) : this.nested.create(), present);
	}

	override clone(state: S | PresentState<S>): S | PresentState<S> {
		return this.#wrap(this.nested.clone(this.#unwrap(state)), this.presence === "none" ? 0 : (state as PresentState<S>).present);
	}

	override createGroups(): GroupedStates<S | PresentState<S>> {
		return new FilteredGroups(this);
	}
}

/** Picks the rows out first and then hands them on together. */
class FilteredGroups<S> implements MaskedStates<S | PresentState<S>> {
	readonly #function: FilteredFunction<S>;
	readonly #nested: MaskedStates<S>;
	#present = new Uint32Array(0);

	constructor(aggregate: FilteredFunction<S>) {
		this.#function = aggregate;
		this.#nested = nestedGroups(aggregate.nested);
	}

	ensure(count: number): void {
		this.#nested.ensure(count);
		if (this.#function.presence !== "none") this.#present = grown(this.#present, count);
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (start >= end) return;
		const { name, onlyAdds, negate, condition } = this.#function;
		if (delta && (onlyAdds || !(negate || condition))) checkNoneRemoved(name, delta, start, end);
		const mask = this.#function.mask(args, start, end);
		let count = end - start;
		if (mask) {
			count = countOnes(mask, 0, mask.length);
			if (count === 0) return;
		}
		const inner = this.#function.innerColumns(args);
		if (!mask || count === end - start) {
			this.#mark(groups, start, end, delta);
			this.#nested.add(groups, inner, start, end, delta);
			return;
		}
		const rows = rowsOf(mask, start, count);
		const chosen = new Uint32Array(count);
		for (let i = 0; i < count; i++) chosen[i] = groups[rows[i]!]!;
		const chosenDelta = delta && chooseDelta(delta, rows);
		this.#mark(chosen, 0, count, chosenDelta);
		this.#nested.add(chosen, choose(inner, rows), 0, count, chosenDelta);
	}

	#mark(groups: Uint32Array, start: number, end: number, delta: Int8Array | undefined): void {
		const present = this.#present;
		const { presence } = this.#function;
		if (presence === "flag") for (let row = start; row < end; row++) present[groups[row]!] = 1;
		else if (presence === "counter") for (let row = start; row < end; row++) present[groups[row]!]! += delta ? delta[row]! : 1;
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		if (start >= end) return;
		const mask = this.#function.mask(args, start, end);
		const inner = this.#function.innerColumns(args);
		if (mask) this.#addMasked(group, inner, start, end, mask, delta);
		else this.#nested.addToOne(group, inner, start, end, delta);
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, where: Uint8Array, delta?: Int8Array): void {
		if (start >= end) return;
		const mask = this.#function.mask(args, start, end) ?? where;
		if (mask !== where) for (let i = 0; i < mask.length; i++) mask[i]! &= where[i]!;
		this.#addMasked(group, this.#function.innerColumns(args), start, end, mask, delta);
	}

	#addMasked(group: number, inner: readonly Column[], start: number, end: number, mask: Uint8Array, delta: Int8Array | undefined): void {
		const count = countOnes(mask, 0, mask.length);
		if (count === 0) return;
		const { presence } = this.#function;
		if (presence === "flag") this.#present[group] = 1;
		// Proton counts rows that are taken out up as well when all rows are in one group
		else if (presence === "counter") this.#present[group]! += count;
		if (count === mask.length && !delta) this.#nested.addToOne(group, inner, start, end);
		else if (this.#nested.addToOneWhere) this.#nested.addToOneWhere(group, inner, start, end, mask, delta);
		else {
			const rows = rowsOf(mask, start, count);
			this.#nested.addToOne(group, choose(inner, rows), 0, count, delta && chooseDelta(delta, rows));
		}
	}

	results(groups: Uint32Array): Column {
		if (this.#function.presence === "none") return this.#nested.results(groups);
		const nulls = new Uint8Array(groups.length);
		let some = 0;
		for (let i = 0; i < groups.length; i++) {
			if (this.#present[groups[i]!] !== 0) continue;
			nulls[i] = 1;
			some++;
		}
		if (some === 0) return new ColumnNullable(this.#nested.results(groups), nulls);
		// what the function inside gives for no rows must not be seen, not even as an error
		const filled = new Uint32Array(groups.length - some);
		const rows = new Int32Array(groups.length).fill(-1);
		let n = 0;
		for (let i = 0; i < groups.length; i++) {
			if (nulls[i] !== 0) continue;
			rows[i] = n;
			filled[n++] = groups[i]!;
		}
		return new ColumnNullable(this.#nested.results(filled).gather(rows), nulls);
	}

	get(group: number): S | PresentState<S> {
		const nested = this.#nested.get(group);
		return this.#function.presence === "none" ? nested : { present: this.#present[group]!, nested };
	}

	merge(group: number, state: S | PresentState<S>): void {
		const { presence } = this.#function;
		if (presence === "none") {
			this.#nested.merge(group, state as S);
			return;
		}
		const { present, nested } = state as PresentState<S>;
		if (presence === "flag") this.#present[group]! |= present;
		else this.#present[group]! += present;
		this.#nested.merge(group, nested);
	}

	restore(group: number, state: S | PresentState<S>): void {
		if (this.#function.presence === "none") {
			restoreState(this.#nested, group, state as S);
			return;
		}
		const { present, nested } = state as PresentState<S>;
		this.#present[group] = present;
		restoreState(this.#nested, group, nested);
	}

	save(groups: Uint32Array, output: ByteWriter): void {
		if (this.#function.presence !== "none") writePicked(output, this.#present, groups);
		saveStates(this.#function.nested, this.#nested, groups, output);
	}

	mergeSaved(input: ByteReader, groups: Uint32Array, count: number): void {
		const { presence } = this.#function;
		const present = this.#present;
		if (presence !== "none") {
			const saved = new Uint32Array(alignedBytes(input, 4 * count));
			if (presence === "flag") for (let i = 0; i < count; i++) present[groups[i]!]! |= saved[i]!;
			else for (let i = 0; i < count; i++) present[groups[i]!]! += saved[i]!;
		}
		mergeSaved(this.#function.nested, this.#nested, input, groups, count);
	}

	reset(group: number): void {
		this.#nested.reset(group);
		if (this.#function.presence !== "none") this.#present[group] = 0;
	}
}

/** The numbers of the `count` rows that a mask of ones and zeros lets through; its first place stands for row `start`. */
function rowsOf(mask: Uint8Array, start: number, count: number): Int32Array {
	// a place more, because the number after the last one is written too
	const rows = new Int32Array(count + 1);
	let found = 0;
	for (let i = 0; i < mask.length; i++) {
		rows[found] = start + i;
		found += mask[i]!;
	}
	return rows.subarray(0, count);
}

const choose = (columns: readonly Column[], rows: Int32Array): Column[] => columns.map((column) => column.gather(rows));

function chooseDelta(delta: Int8Array, rows: Int32Array): Int8Array {
	const chosen = new Int8Array(rows.length);
	for (let i = 0; i < rows.length; i++) chosen[i] = delta[rows[i]!]!;
	return chosen;
}

/** The combinator for functions that do not know nulls. `types` are those with `nullable`. */
export function skipNulls(nested: AggregateFunction, options: NullOptions, forChangelog: boolean): AggregateFunction {
	const { argumentTypes, parameters, defaultWhenEmpty } = options;
	const nullableResult = !defaultWhenEmpty && nested.resultType.canBeNullable;
	const unary = argumentTypes.length === (forChangelog ? 2 : 1);
	if (forChangelog && argumentTypes.length === 1)
		throw new DbError("LOGICAL_ERROR", "Aggregate function combinator '_null_retract' requires at least two arguments");
	if (argumentTypes.length > 8) {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Maximum number of arguments for aggregate function with nullable types is 8");
	}
	return new FilteredFunction(nested, {
		name: nested.name,
		argumentTypes,
		parameters,
		condition: false,
		nullableResult,
		writesPresence: !unary || nullableResult || defaultWhenEmpty,
		counts: forChangelog,
	}) as AggregateFunction;
}
