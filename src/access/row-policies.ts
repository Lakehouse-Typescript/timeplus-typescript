import { DbError } from "../common/errors.ts";
import type { Expression } from "../parser/ast.ts";
import { parseExpression } from "../parser/index.ts";
import type { TableId } from "../storage/table.ts";
import { isIn } from "./entities.ts";
import type { AccessStorages } from "./storage.ts";

/** Conditions that decide which rows of a table a user sees. */

type Filters = ReadonlyMap<string, Expression | undefined>;

const keyOf = (database: string, table: string): string => `${database}\0${table}`;

function truthOf(node: Expression): boolean | undefined {
	if (node.kind !== "literal") return undefined;
	const { value } = node;
	switch (value.type) {
		case "null":
			return false;
		case "bool":
			return value.value;
		case "uint64":
		case "int64":
		case "float64":
			return Number(value.value) !== 0;
		default:
			return undefined;
	}
}

const truth = (value: boolean): Expression => ({ kind: "literal", value: { type: "bool", value } });

/** `a AND b`, or `a OR b`, without the constants among the conditions. */
function joinConditions(name: "and" | "or", conditions: readonly Expression[]): Expression {
	const neutral = name === "and";
	const args = conditions.filter((condition) => truthOf(condition) === undefined);
	if (conditions.some((condition) => truthOf(condition) === !neutral)) return truth(!neutral);
	if (args.length === 0) return truth(neutral);
	return args.length === 1 ? args[0]! : { kind: "function", name, args };
}

/** The conditions for a user, by table. Tables without a policy for anybody are not in it. */
export function filtersFor(
	user: string,
	roles: ReadonlySet<string>,
	storages: AccessStorages,
	othersReadRows: boolean,
	log: (message: string) => void,
): Filters {
	const byTable = new Map<string, { permissions: Expression[]; restrictions: Expression[] }>();
	for (const [, { name, filter, place, to, restrictive }] of storages.entities("row_policy")) {
		if (filter === "") continue;
		let condition: Expression;
		try {
			condition = parseExpression(filter);
		} catch (error) {
			if (!(error instanceof DbError)) throw error;
			log(`Could not parse the condition SELECT_FILTER of row policy \`${name}\`: ${error.message}`);
			continue;
		}
		const key = keyOf(place.database, place.table);
		const parts = byTable.get(key) ?? { permissions: [], restrictions: [] };
		byTable.set(key, parts);
		if (isIn(to, user, roles)) (restrictive ? parts.restrictions : parts.permissions).push(condition);
	}
	return new Map(
		Array.from(byTable, ([key, { permissions, restrictions }]) => {
			if (permissions.length > 0 || !othersReadRows) restrictions.push(joinConditions("or", permissions));
			const all = joinConditions("and", restrictions);
			return [key, truthOf(all) ? undefined : all];
		}),
	);
}

export const filterOf = (filters: Filters, { database, name }: TableId): Expression | undefined => filters.get(keyOf(database, name));
