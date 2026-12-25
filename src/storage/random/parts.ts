import { type Column, ColumnArray, type ColumnTuple } from "../../columns/index.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { ArrayType, isArray, isTuple, TupleType } from "../../types/index.ts";

/** What is made in one go: a column, or all wanted columns `n.a`, `n.b` of a nested one, whose arrays have the same sizes. */
export interface RandomPart extends NameAndType {
	/** The columns that come out of it. */
	readonly columns: Header;
	split(column: Column): readonly Column[];
}

function splitArrays(column: Column): readonly Column[] {
	const { offsets, data } = column as ColumnArray;
	return (data as ColumnTuple).elements.map((element) => new ColumnArray(offsets, element));
}

/** The parts in the order in which Proton makes them: nested columns come last, by name. */
export function randomParts(header: Header): RandomPart[] {
	const nested = new Map<string, NameAndType[]>();
	const parts: RandomPart[] = [];
	for (const column of header) {
		const { name, type } = column;
		const dot = name.indexOf(".");
		if (isArray(type) && dot > 0 && dot + 1 < name.length) {
			const whole = name.slice(0, dot);
			const others = nested.get(whole);
			if (others) others.push(column);
			else nested.set(whole, [column]);
			continue;
		}
		// Proton takes tuples with names apart and does not find them afterwards.
		const inner = isArray(type) ? type.nested : type;
		if (isTuple(inner) && inner.hasNames) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block`);
		parts.push({ name, type, columns: [column], split: (made) => [made] });
	}
	for (const [name, columns] of [...nested].sort(([a], [b]) => (a < b ? -1 : 1))) {
		const names = columns.map((column) => column.name.slice(name.length + 1));
		const elements = columns.map(({ type }) => (type as ArrayType).nested);
		parts.push({ name, type: new ArrayType(new TupleType(elements, names)), columns, split: splitArrays });
	}
	return parts;
}
