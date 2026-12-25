import { type Column, type ColumnBuilder, ColumnConst, ColumnVector } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { deltaColumn } from "../interpreter/rewrite/walk.ts";
import type { CheckpointStates } from "../processors/checkpoint.ts";
import { Chunk } from "../processors/chunk.ts";
import { distinctTable } from "../processors/hash-table/choose.ts";
import type { KeyTable } from "../processors/hash-table/key-table.ts";
import type { Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import { plainColumn } from "../processors/plain-column.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";
import { types } from "../types/index.ts";
import { LatestRows } from "./latest-rows.ts";
import { QueueOperator } from "./queue-operator.ts";
import { loadColumn, saveColumn } from "./state-columns.ts";

export interface ChangelogConvertOptions {
	/** Columns that make a row unique. */
	readonly keys: readonly string[];
	/** Rows with a smaller value here than the last one with the same keys are left out. */
	readonly version?: string | undefined;
	/** Of rows with the same version the later one wins. */
	readonly lateInsertOverrides: boolean;
	/** `default_hash_table = 'hybrid'` */
	readonly hybrid: boolean;
}

/** Makes a changelog of rows: a row with a key that was there before takes the old row back with `_tp_delta = -1`. */
export class ChangelogConvertStep extends TransformStep {
	readonly name: string;
	readonly #header: Header;
	readonly options: ChangelogConvertOptions;

	constructor(input: PlanStep, header: Header, options: ChangelogConvertOptions) {
		super(input);
		this.name = `${options.hybrid ? "Hybrid" : ""}ChangelogConvertStep`;
		this.#header = [...header.filter(({ name }) => name !== deltaColumn), { name: deltaColumn, type: types.int8 }];
		this.options = options;
	}

	get traits() {
		return { distinct: true, sorting: false, singleStream: false, streams: true, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return this.derive(input!, this.#header);
	}

	build([input]: readonly Operator[]): Operator {
		return new ChangelogConvertTransform(input!, this.header, this.options);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple(`${this.options.hybrid ? "Hybrid" : ""}ChangelogConvertTransform`, this.header);
	}
}

/** Deltas for as many rows as are asked for. */
const deltasOf = (delta: 1 | -1, rows: number): Column => new ColumnConst(ColumnVector.of("i8", [delta]), rows);

/** The last row of each key among the rows of one input. */
class LastRows {
	table: KeyTable | undefined;
	readonly latest = new LatestRows();
	/** Rows that were left out because they had an older version. */
	late = 0;
}

/**
 * Keeps the last row of each key. For rows whose keys are known it first gives the old rows, taken back, and then the new ones. Of
 * several rows with the same key in one chunk only the last one counts. Several inputs, such as the shards of a stream, do not know of
 * each other: the same key can have a row in each.
 */
export class ChangelogConvertTransform extends QueueOperator {
	readonly name: string;
	readonly #options: ChangelogConvertOptions;
	/** The columns that are kept: those of the output, and then others that are needed. */
	readonly #kept: Header;
	/** Their places in the input. */
	readonly #positions: readonly number[];
	/** Places of the keys and of the version among the columns that are kept. */
	readonly #keys: readonly number[];
	readonly #version: number;
	/** By the number of the input. */
	readonly #inputs: readonly LastRows[];

	constructor(input: Operator, header: Header, options: ChangelogConvertOptions) {
		super(header, input);
		this.name = `${options.hybrid ? "Hybrid" : ""}ChangelogConvertTransform`;
		this.#options = options;
		const { keys, version } = options;
		const names = [...new Set([...header.slice(0, -1).map(({ name }) => name), ...keys, ...(version === undefined ? [] : [version])])];
		this.#positions = names.map((name) => {
			const position = input.header.findIndex((column) => column.name === name);
			if (position < 0) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block`);
			return position;
		});
		this.#kept = this.#positions.map((position) => input.header[position]!);
		this.#keys = keys.map((name) => names.indexOf(name));
		this.#version = version === undefined ? -1 : names.indexOf(version);
		this.#inputs = Array.from({ length: input.streams }, () => new LastRows());
		this.heldBytes = () => this.#inputs.reduce((sum, { latest, table }) => sum + latest.byteSize + (table?.byteSize ?? 0), 0);
	}

	protected take(chunk: Chunk): void {
		const { rows, columns, context } = chunk;
		const kept = this.#positions.map((position) => columns[position]!.full());
		if (rows === 0) {
			context?.checkpoint?.save(this.node, 1, (output) => {
				for (const { latest, late } of this.#inputs) {
					const all = latest.all();
					output.varUInt(late);
					output.varUInt(latest.size);
					if (all) for (const [i, column] of all.entries()) saveColumn(output, this.#kept[i]!.type, column);
				}
			});
			this.push(chunk.with(this.#withDelta(kept, 1, 0)));
			return;
		}
		const last = this.#inputs[context?.input ?? 0]!;
		const { groups, isNew } = this.#number(last, kept, rows);
		const block = last.latest.add(kept, groups, last.table!.size);
		if (isNew) {
			last.latest.updateAll(block);
			this.push(chunk.with(this.#withDelta(kept, 1, rows)));
			return;
		}
		const mask = new Uint8Array(rows);
		const retracted = this.#update(last, block, groups, mask);
		if (retracted) {
			const { input } = context ?? {};
			this.push(
				new Chunk(retracted.columns, retracted.rows, { consecutive: true, avoidWatermark: true, ...(input !== undefined && { input }) }),
			);
		}
		let count = 0;
		for (let row = 0; row < rows; row++) count += mask[row]!;
		const left = count === rows ? kept : kept.map((column) => column.filter(mask, count));
		this.push(chunk.with(this.#withDelta(left, 1, count), count));
	}

	/** Numbers the keys of rows. */
	#number(last: LastRows, kept: readonly Column[], rows: number): { groups: Uint32Array; isNew: boolean } {
		const keys = this.#keys.map((position) => plainColumn(kept[position]!));
		last.table ??= distinctTable(
			keys,
			this.#keys.map((position) => this.#kept[position]!.type),
		);
		const groups = new Uint32Array(rows);
		return { groups, isNew: last.table.insert(keys, rows, groups) === rows };
	}

	/** The columns of the output out of those that are kept. */
	#withDelta(kept: readonly Column[], delta: 1 | -1, rows: number): Column[] {
		return [...kept.slice(0, this.header.length - 1), deltasOf(delta, rows)];
	}

	/** Marks the rows that are now the last ones of their keys. Returns the rows in whose place they come, if there are any. */
	#update(last: LastRows, block: number, groups: Uint32Array, mask: Uint8Array): { columns: Column[]; rows: number } | undefined {
		const { latest } = last;
		const versions = this.#version < 0 ? undefined : latest.columnsOf(block)[this.#version]!;
		const enough = this.#options.lateInsertOverrides ? 0 : 1;
		const builders: ColumnBuilder[] = [];
		let retracted = 0;
		for (let row = 0; row < groups.length; row++) {
			const group = groups[row]!;
			const oldBlock = latest.blockOf(group);
			if (oldBlock >= 0) {
				const old = latest.columnsOf(oldBlock);
				const oldRow = latest.rowOf(group);
				if (versions && versions.compare(row, old[this.#version]!, oldRow, -1) < enough) {
					last.late++;
					continue;
				}
				if (oldBlock === block) mask[oldRow] = 0;
				else {
					if (retracted++ === 0) for (let i = 0; i < this.header.length - 1; i++) builders.push(old[i]!.builder());
					for (let i = 0; i < builders.length; i++) builders[i]!.appendFrom(old[i]!, oldRow);
				}
			}
			latest.update(group, block, row);
			mask[row] = 1;
		}
		if (retracted === 0) return undefined;
		const columns = this.#withDelta(
			builders.map((builder) => builder.finish()),
			-1,
			retracted,
		);
		return { columns, rows: retracted };
	}

	override get hasState(): boolean {
		return true;
	}

	override restore(states: CheckpointStates): void {
		states.load(this.node, (input) => {
			for (const last of this.#inputs) {
				last.late = input.varUInt();
				const rows = input.varUInt();
				if (rows === 0) continue;
				const kept = this.#kept.map(({ type }) => loadColumn(input, type, rows));
				const { groups } = this.#number(last, kept, rows);
				last.latest.updateAll(last.latest.add(kept, groups, rows));
			}
		});
	}
}
