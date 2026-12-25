import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { loadColumn, saveColumn } from "../../streaming/state-columns.ts";
import type { Chunk } from "../chunk.ts";
import type { SizeLimits } from "../descriptions.ts";
import { distinctTable, setBytes } from "../hash-table/choose.ts";
import { KeyColumns, type KeyTable } from "../hash-table/key-table.ts";
import { checkSize } from "../limits.ts";
import type { Operator } from "../operator.ts";
import { StatefulTransform } from "../stateful-transform.ts";

function positionOf(header: Header, name: string): number {
	const position = header.findIndex((column) => column.name === name);
	if (position >= 0) return position;
	const names = header.map((column) => column.name).join(", ");
	throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block. There are only columns: ${names}`);
}

/** Finds rows by the values in some of their columns. */
export class KeyFinder {
	/** Positions of the keys that are not constant. */
	readonly #positions: readonly number[];
	readonly #header: Header;
	#table: KeyTable | undefined;
	#bytes: ((keys: number) => number) | undefined;
	#groups = new Uint32Array(0);
	/** The keys themselves, if they have to be saved. */
	#kept: KeyColumns | undefined;

	/** Without names all columns are keys. */
	constructor(header: Header, names?: readonly string[], keepConstants = false) {
		this.#header = header;
		const positions = names?.length ? names.map((name) => positionOf(header, name)) : [...header.keys()];
		this.#positions = keepConstants ? positions : positions.filter((position) => !header[position]!.constant);
	}

	/** All keys are constant, so all rows are the same. */
	get empty(): boolean {
		return this.#positions.length === 0;
	}

	/** Number of different keys. */
	get size(): number {
		return this.#table?.size ?? 0;
	}

	/** The memory for the keys, or what Proton takes for them if that is more. */
	get heldBytes(): number {
		return Math.max(this.#table?.byteSize ?? 0, this.countedBytes);
	}

	/** The bytes that Proton takes for the keys. */
	get countedBytes(): number {
		return this.#bytes?.(this.size) ?? 0;
	}

	#prepare(columns: readonly Column[], rows: number): { keys: Column[]; table: KeyTable; groups: Uint32Array } {
		const keys = this.#positions.map((position) => columns[position]!.full());
		const types = this.#positions.map((position) => this.#header[position]!.type);
		this.#table ??= distinctTable(keys, types);
		this.#bytes ??= setBytes(keys, types);
		if (this.#groups.length < rows) this.#groups = new Uint32Array(rows);
		return { keys, table: this.#table, groups: this.#groups };
	}

	/** Must be called before the first rows if {@link save} will be. */
	keepKeys(): void {
		this.#kept = new KeyColumns();
	}

	/** Adds the keys of all rows. Gives the first row of each key that is new, in the order of the rows. */
	insert(columns: readonly Column[], rows: number): Uint32Array {
		const { keys, table, groups } = this.#prepare(columns, rows);
		table.insert(keys, rows, groups);
		const fresh = table.fresh.subarray(0, table.added);
		this.#kept?.append(keys, fresh);
		// The table takes a null before all other keys of the same rows.
		if (table.hasNull && fresh.length > 1 && fresh[0]! > fresh[1]!) return fresh.slice().sort();
		return fresh;
	}

	/** Adds the keys of all rows and gives the number of the key of each row. */
	groups(columns: readonly Column[], rows: number): Uint32Array {
		const { keys, table, groups } = this.#prepare(columns, rows);
		table.insert(keys, rows, groups);
		this.#kept?.append(keys, table.fresh.subarray(0, table.added));
		return groups;
	}

	/** The number of the key of each row, or `NO_GROUP` for keys that were never added. */
	find(columns: readonly Column[], rows: number): Uint32Array {
		const { keys, table, groups } = this.#prepare(columns, rows);
		table.find(keys, rows, groups);
		return groups;
	}

	save(output: ByteWriter): void {
		const { size } = this;
		output.varUInt(size);
		if (size === 0) return;
		for (const [i, position] of this.#positions.entries()) saveColumn(output, this.#header[position]!.type, this.#kept!.columns![i]!);
	}

	/** Adds the keys that {@link save} has written; they get the same numbers. */
	load(input: ByteReader): void {
		const size = input.varUInt();
		if (size === 0) return;
		const columns: Column[] = [];
		for (const position of this.#positions) columns[position] = loadColumn(input, this.#header[position]!.type, size);
		this.insert(columns, size);
	}
}

/** `DISTINCT`: lets the first row with each key pass. */
export class DistinctTransform extends StatefulTransform {
	readonly name = "DistinctTransform";
	readonly #finder: KeyFinder;
	readonly #limits: SizeLimits;
	readonly #limitHint: number;
	readonly #streaming: boolean;
	#only = false;

	/** `limitHint` is the number of rows that are enough, or 0. */
	constructor(input: Operator, columns: readonly string[], limits: SizeLimits, limitHint: number, streaming = false) {
		super(input.header, input);
		this.#finder = new KeyFinder(input.header, columns);
		this.heldBytes = () => this.#finder.heldBytes;
		this.#limits = limits;
		this.#limitHint = limitHint;
		this.#streaming = streaming;
		if (streaming) this.#finder.keepKeys();
	}

	override get hasState(): boolean {
		return this.#streaming;
	}

	protected save(output: ByteWriter): void {
		output.u8(this.#only ? 1 : 0);
		this.#finder.save(output);
	}

	protected load(input: ByteReader): void {
		this.#only = input.u8() === 1;
		this.#finder.load(input);
	}

	protected compute(chunk: Chunk): Chunk | undefined {
		const { columns, rows } = chunk;
		const finder = this.#finder;
		if (this.#only || (this.#limitHint > 0 && finder.size >= this.#limitHint)) {
			this.stop();
			return undefined;
		}
		// Constants have a row to give also if the chunk has none.
		if (finder.empty && (rows > 0 || columns.every((column) => column.isConst))) {
			this.#only = true;
			return chunk.slice(0, 1);
		}
		if (rows === 0) return chunk;
		const fresh = finder.insert(columns, rows);
		const enough = fresh.length > 0 && !checkSize(this.#limits, finder.size, finder.countedBytes, "DISTINCT", "SET_SIZE_LIMIT_EXCEEDED");
		if (fresh.length === rows && !enough) return chunk;
		if (fresh.length === 0 || enough) return chunk.context && chunk.slice(0, 0);
		return chunk.with(
			columns.map((column) => column.gather(fresh)),
			fresh.length,
		);
	}
}
