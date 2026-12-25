import { DbError } from "../../common/errors.ts";

type Named = readonly { readonly name: string }[];

/**
 * For each column that is wanted, the position of the one that another server sent for it. Columns with the same name belong together.
 * The others are matched in their order, since some expressions have a name of their own only here.
 */
export function matchColumns(given: Named, wanted: Named): number[] {
	const positions = wanted.map(({ name }) => given.findIndex((column) => column.name === name));
	const used = new Set(positions);
	const rest = Array.from(given, (_, i) => i).filter((i) => !used.has(i));
	const missing = positions.filter((position) => position < 0).length;
	if (missing > 0 && missing !== rest.length) {
		throw new DbError(
			"NUMBER_OF_COLUMNS_DOESNT_MATCH",
			`Number of columns doesn't match (source: ${given.length} and result: ${wanted.length})`,
		);
	}
	return positions.map((position) => (position < 0 ? rest.shift()! : position));
}
