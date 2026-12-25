import type { Column } from "../columns/index.ts";
import type { DataType } from "../types/index.ts";

export interface NameAndType {
	readonly name: string;
	readonly type: DataType;
	/** One row, if the column is known to have the same value in all rows. */
	readonly constant?: Column | undefined;
}

/** The names and types of the columns of a table or of a result. */
export type Header = readonly NameAndType[];

export interface NamedColumn extends NameAndType {
	readonly column: Column;
}

/** Rows as they travel to and from clients, files and tables: named columns of the same length. */
export class Block {
	readonly columns: readonly NamedColumn[];
	readonly rows: number;

	constructor(columns: readonly NamedColumn[], rows: number = columns[0]?.column.size ?? 0) {
		this.columns = columns;
		this.rows = rows;
	}

	/** A block without rows. */
	static empty(header: Header): Block {
		return new Block(
			header.map(({ name, type }) => ({ name, type, column: type.createColumn() })),
			0,
		);
	}

	get header(): Header {
		return this.columns;
	}

	find(name: string): NamedColumn | undefined {
		return this.columns.find((column) => column.name === name);
	}

	slice(start: number, end: number): Block {
		return new Block(
			this.columns.map((column) => ({ ...column, column: column.column.slice(start, end) })),
			end - start,
		);
	}
}
