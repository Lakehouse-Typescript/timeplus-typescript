import type { NameAndType } from "../common/block.ts";
import { findHints } from "../common/hints.ts";
import type { Expression, SettingChange } from "../parser/ast.ts";
import type { DataType } from "../types/index.ts";

export type DefaultKind = "default" | "materialized" | "alias" | "ephemeral" | "auto_increment";

/** One column in `CREATE STREAM`. */
export interface ColumnDescription {
	readonly name: string;
	readonly type: DataType;
	readonly defaultKind?: DefaultKind | undefined;
	/** Absent for a plain `ephemeral`. */
	readonly defaultExpression?: Expression | undefined;
	readonly comment: string;
	readonly codec?: Expression | undefined;
	readonly ttl?: Expression | undefined;
	readonly settings?: readonly SettingChange[] | undefined;
}

/** The columns of a table, in order. */
export class ColumnsDescription implements Iterable<ColumnDescription> {
	readonly #list: readonly ColumnDescription[];
	readonly #byName: ReadonlyMap<string, ColumnDescription>;

	constructor(list: readonly ColumnDescription[]) {
		this.#list = list;
		this.#byName = new Map(list.map((column) => [column.name, column]));
	}

	/** Columns without defaults and all else. */
	static of(columns: Iterable<NameAndType>): ColumnsDescription {
		return new ColumnsDescription(Array.from(columns, ({ name, type }) => ({ name, type, comment: "" })));
	}

	[Symbol.iterator](): Iterator<ColumnDescription> {
		return this.#list[Symbol.iterator]();
	}

	get size(): number {
		return this.#list.length;
	}

	get all(): readonly ColumnDescription[] {
		return this.#list;
	}

	get(name: string): ColumnDescription | undefined {
		return this.#byName.get(name);
	}

	has(name: string): boolean {
		return this.#byName.has(name);
	}

	/** A name that looks like one that is not there. */
	hints(name: string): string[] {
		return findHints(
			name,
			this.#list.map((column) => column.name).filter((other) => !other.includes(".")),
			1,
		);
	}

	/** Columns that `SELECT *` gives and that an `INSERT` without a list of columns fills. */
	get ordinary(): readonly ColumnDescription[] {
		return this.#list.filter(
			(column) => !column.defaultKind || column.defaultKind === "default" || column.defaultKind === "auto_increment",
		);
	}

	get materialized(): readonly ColumnDescription[] {
		return this.#list.filter((column) => column.defaultKind === "materialized");
	}

	get aliases(): readonly ColumnDescription[] {
		return this.#list.filter((column) => column.defaultKind === "alias");
	}

	/** Columns that are stored. */
	get physical(): readonly ColumnDescription[] {
		return this.#list.filter((column) => column.defaultKind !== "alias" && column.defaultKind !== "ephemeral");
	}

	/** Columns that an `INSERT` may name. */
	get insertable(): readonly ColumnDescription[] {
		return this.#list.filter((column) => column.defaultKind !== "alias" && column.defaultKind !== "materialized");
	}
}
