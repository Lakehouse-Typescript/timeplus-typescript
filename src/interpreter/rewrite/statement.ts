import { DbError } from "../../common/errors.ts";
import { cloneNode, type SelectQuery, type SelectUnion, type UnionMode, type WithItem } from "../../parser/index.ts";
import { addWithExpressions, type WithExpressions, withExpressions } from "./with.ts";

/** Changes of a whole statement, made right after it was parsed. */

type Query = SelectQuery | SelectUnion;

function isUnion(node: unknown): node is SelectUnion {
	return node !== null && typeof node === "object" && (node as Query).kind === "union";
}

/** Calls `visit` for all unions in a statement of any kind, inner ones first. */
function visitUnions(node: unknown, visit: (union: SelectUnion) => void): void {
	if (node === null || typeof node !== "object") return;
	for (const child of Object.values(node)) visitUnions(child, visit);
	if (isUnion(node)) visit(node);
}

/** Copies the `WITH` of the first query of a union to all others (`enable_global_with_statement`). */
export function applyWithGlobal(statement: object): void {
	if (!isUnion(statement)) {
		for (const child of Object.values(statement)) if (child !== null && typeof child === "object") applyWithGlobal(child);
		return;
	}
	const [first, ...others] = statement.queries;
	if (first?.kind !== "select" || !first.with) return;
	const items = first.with;
	const expressions = withExpressions(items);
	for (const query of others) copyWith(query, items, expressions);
}

function copyWith(query: Query, items: WithItem[], expressions: WithExpressions): void {
	if (query.kind === "union") for (const inner of query.queries) copyWith(inner, items, expressions);
	else if (query.with) addWithExpressions(query.with, expressions);
	else query.with = cloneNode(items);
}

/**
 * Puts `INTERSECT` and `EXCEPT` into unions of their own.
 * `INTERSECT` belongs to the query in front of it, and `EXCEPT` to everything in front of it:
 * `a UNION ALL b EXCEPT c INTERSECT d` → `(a UNION ALL b) EXCEPT (c INTERSECT d)`.
 */
export function separateIntersectExcept(statement: object): void {
	visitUnions(statement, (union) => {
		if (!union.modes.length || union.separated) return;
		const separate = (mode: UnionMode, left: Query, right: Query): SelectUnion => ({
			kind: "union",
			queries: [left, right],
			modes: [mode],
			separated: true,
		});
		let queries: Query[] = [union.queries[0]!];
		let modes: UnionMode[] = [];
		union.modes.forEach((mode, i) => {
			const right = union.queries[i + 1]!;
			if (mode.startsWith("except")) {
				queries = [separate(mode, { kind: "union", queries, modes }, right)];
				modes = [];
			} else if (mode.startsWith("intersect")) {
				const left = queries.pop()!;
				if (left.kind === "union" && left.separated && left.modes[0]!.startsWith("except")) {
					left.queries[1] = separate(mode, left.queries[1]!, right);
					queries.push(left);
				} else queries.push(separate(mode, left, right));
			} else {
				queries.push(right);
				modes.push(mode);
			}
		});
		union.queries = queries;
		union.modes = modes;
	});
}

/** `union_default_mode` tells what `UNION` alone means. After this, all modes of a union are the same, and unions are flat where they can be. */
export function normalizeUnions(statement: object, defaultMode: string): void {
	const modeOf = (mode: UnionMode): UnionMode => {
		if (mode !== "unspecified") return mode;
		const fallback = defaultMode.toLowerCase();
		if (fallback === "all" || fallback === "distinct") return fallback;
		throw new DbError(
			"EXPECTED_ALL_OR_DISTINCT",
			"Expected ALL or DISTINCT in SelectWithUnion query, because setting (union_default_mode) is empty",
		);
	};
	visitUnions(statement, (union) => {
		if (union.separated) return;
		const { queries, modes } = union;
		// The last DISTINCT takes in all that stands in front of it.
		let lastDistinct = modes.length - 1;
		while (lastDistinct >= 0 && modeOf(modes[lastDistinct]!) !== "distinct") lastDistinct--;

		const flat: Query[] = [];
		if (lastDistinct >= 0) {
			const inner = queries.slice(0, lastDistinct + 2).flatMap(allQueries);
			flat.push({ kind: "union", queries: inner, modes: inner.slice(1).map(() => "distinct" as const) });
		}
		for (const query of lastDistinct >= 0 ? queries.slice(lastDistinct + 2) : queries) {
			if (query.kind === "union" && !query.separated && query.modes[0] !== "distinct") flat.push(...query.queries);
			else flat.push(query);
		}
		const [only] = flat;
		if (flat.length === 1 && only?.kind === "union" && !only.separated) {
			// As in Proton, a `FORMAT` behind the outer union is lost.
			delete union.output;
			union.queries = only.queries;
			union.modes = only.modes;
		} else {
			union.queries = flat;
			union.modes = flat.slice(1).map(() => "all" as const);
		}
	});
}

function allQueries(query: Query): Query[] {
	return query.kind === "union" && !query.separated ? query.queries.flatMap(allQueries) : [query];
}
