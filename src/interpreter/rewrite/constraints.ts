import { DbError } from "../../common/errors.ts";
import { aliasOrColumnName, cloneNode, type Expression, type FunctionCall, type SelectQuery } from "../../parser/index.ts";
import type { ColumnSize, TableMetadata } from "../../storage/table.ts";
import { call } from "../tree.ts";
import { ComparisonGraph, type Relation, relationOf, relationOfAtom } from "./comparison-graph.ts";
import { identifiersOf } from "./names.ts";
import { type Atom, type Group, makeAtom, makeGroup, moveNotIntoFunction, NormalForm } from "./normal-form.ts";
import { nameOf, rewrite, visitChildren } from "./walk.ts";

/** Simpler conditions with the help of `CONSTRAINT … ASSUME`. */

/** What the constraints of a table say, in normal form. */
interface Knowledge {
	readonly groups: readonly Group[];
	/** Places of an atom in {@link groups}, by its hash. */
	readonly atoms: ReadonlyMap<bigint, readonly { readonly group: number; readonly atom: Atom }[]>;
	readonly graph: ComparisonGraph;
}

const known = new WeakMap<object, Knowledge>();
const noConstraints = {};

function knowledgeOf({ constraints }: TableMetadata): Knowledge {
	const key = constraints ?? noConstraints;
	let result = known.get(key);
	if (result) return result;
	const groups = (constraints ?? [])
		.filter(({ mode }) => mode === "assume")
		.flatMap(({ definition }) => {
			const form = NormalForm.of(definition.expression);
			if (!form) {
				throw new DbError(
					"TOO_MANY_TEMPORARY_COLUMNS",
					"Cannot convert expression '{}' to CNF, because it produces to many clauses." +
						"Size of boolean formula in CNF can be exponential of size of source formula.",
				);
			}
			return form.moveNotOutOfFunctions().groups;
		});
	const atoms = new Map<bigint, { group: number; atom: Atom }[]>();
	groups.forEach((group, i) => {
		for (const atom of group) {
			const places = atoms.get(atom.hash);
			if (places) places.push({ group: i, atom });
			else atoms.set(atom.hash, [{ group: i, atom }]);
		}
	});
	const comparisons = groups
		.filter(({ length }) => length === 1)
		.map(([atom]) => moveNotIntoFunction(atom!).node)
		.filter((node): node is FunctionCall => {
			const relation = node.kind === "function" ? relationOf(node.name) : undefined;
			return relation !== undefined && relation !== "not_equals";
		});
	result = { groups, atoms, graph: new ComparisonGraph(comparisons) };
	known.set(key, result);
	return result;
}

function isAlwaysTrue(group: Group, { groups, atoms, graph }: Knowledge): boolean {
	// All atoms of a constraint are there.
	const missing = groups.map(({ length }) => length);
	for (const { hash, negative } of group) {
		for (const place of atoms.get(hash) ?? []) if (place.atom.negative === negative && --missing[place.group]! === 0) return true;
	}
	return group.some((atom) => {
		const { node } = atom;
		return node.kind === "function" && node.args.length === 2 && graph.isAlways(relationOfAtom(atom), node.args[0]!, node.args[1]!);
	});
}

function isAlwaysFalse(atom: Atom, { atoms, graph }: Knowledge): boolean {
	const { hash, negative, node } = atom;
	if (atoms.get(hash)?.some((place) => place.atom.negative !== negative)) return true;
	return node.kind === "function" && node.args.length === 2 && !graph.isPossible(relationOfAtom(atom), node.args[0]!, node.args[1]!);
}

function replaceWithConstants(node: Expression, graph: ComparisonGraph): Expression {
	const constant = graph.constantFor(node);
	if (constant) return constant;
	visitChildren(node, { expression: (child) => replaceWithConstants(child, graph) });
	return node;
}

function primaryKeyColumns({ primaryKey }: TableMetadata): Set<string> {
	return new Set((primaryKey?.expressions ?? []).flatMap((node) => identifiersOf(node).map(nameOf)));
}

/** The stricter of two comparisons that follow each other, as `a < b` and `b <= c`; nothing if they do not. */
function joinRelations(left: Relation, right: Relation | undefined): Relation | undefined {
	if (!right || left === "not_equals" || right === "not_equals") return undefined;
	const isLess = (relation: Relation) => relation.startsWith("less");
	const isGreater = (relation: Relation) => relation.startsWith("greater");
	if ((isGreater(left) && isLess(right)) || (isGreater(right) && isLess(left))) return undefined;
	const isStrict = (relation: Relation) => relation === "less" || relation === "greater";
	if (isStrict(left)) return left;
	if (isStrict(right)) return right;
	return left === "equals" ? right : left;
}

/** For `a < 5` and the constraint `key <= a`: the condition `key < 5`, which lets the index skip rows. */
function conditionOnKey(atom: Atom, keys: readonly Expression[], graph: ComparisonGraph): Atom | undefined {
	const node = atom.node as FunctionCall;
	const relation = relationOf(node.name)!;
	for (const position of [0, 1] as const) {
		if (identifiersOf(node.args[1 - position]!).length) continue;
		const other = node.args[position]!;
		for (const key of keys) {
			const between = position === 0 ? graph.compare(key, other) : graph.compare(other, key);
			const joined = joinRelations(relation, between);
			if (!joined) continue;
			const args = node.args.with(position, cloneNode(key));
			return makeAtom({ ...node, name: joined, args }, atom.negative);
		}
	}
	return undefined;
}

/** Adds `index_hint(…)` with conditions on the primary key that follow from the others. */
function appendIndexHint(form: NormalForm, metadata: TableMetadata, graph: ComparisonGraph): NormalForm {
	const names = primaryKeyColumns(metadata);
	const keys = graph.components.flat().filter((node) => identifiersOf(node).every((column) => names.has(nameOf(column))));
	const hints: Group[] = [];
	for (const group of form.groups) {
		const comparisons = group.filter(({ node }) => {
			if (node.kind !== "function" || node.args.length !== 2) return false;
			const relation = relationOf(node.name);
			return relation !== undefined && relation !== "not_equals";
		});
		const atoms = comparisons.map((atom) => conditionOnKey(atom, keys, graph));
		if (atoms.length && atoms.every((atom) => atom !== undefined)) hints.push(makeGroup(atoms));
	}
	if (!hints.length) return form;
	return new NormalForm([...form.groups, [makeAtom(call("index_hint", new NormalForm(hints).toExpression()!))]]);
}

/** Leaves out of `WHERE` what the constraints of the table make certain. The condition is in normal form. */
export function applyConstraints(select: SelectQuery, metadata: TableMetadata, appendIndex: boolean): void {
	const knowledge = knowledgeOf(metadata);
	const { graph } = knowledge;
	let form = NormalForm.of(select.where!)!
		.moveNotOutOfFunctions()
		.filterGroups((group) => !isAlwaysTrue(group, knowledge))
		.filterAtoms((atom) => !isAlwaysFalse(atom, knowledge))
		.mapAtoms(({ node, negative }) => makeAtom(replaceWithConstants(cloneNode(node), graph), negative))
		.reduce()
		.moveNotIntoFunctions();
	if (appendIndex) form = appendIndexHint(form, metadata, graph);
	const where = form.toExpression();
	if (where) select.where = where;
	else delete select.where;
}

/** Compressed bytes, then uncompressed ones. */
type Price = readonly [compressed: number, uncompressed: number];

const pricePerColumn = 10 * 1024 * 1024;
const priceOfKey: Price = [-1e18, -1e18];
const free: Price = [0, 0];

/** Chooses one of the expressions of each component so that the columns to read are as small as possible. */
function chooseCheapest(components: readonly (readonly Expression[])[], prices: ReadonlyMap<string, Price>): Expression[] {
	let best: Expression[] = [];
	let bestPrice: Price = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
	const chosen: Expression[] = [];
	const visit = (position: number, price: Price, paid: ReadonlySet<string>): void => {
		if (position === components.length) {
			if (price[0] < bestPrice[0] || (price[0] === bestPrice[0] && price[1] < bestPrice[1])) {
				bestPrice = price;
				best = [...chosen];
			}
			return;
		}
		for (const node of components[position]!) {
			const names = new Set(identifiersOf(node).map(nameOf));
			let [compressed, uncompressed] = price;
			for (const name of names) {
				const added = paid.has(name) ? free : (prices.get(name) ?? free);
				compressed += added[0];
				uncompressed += added[1];
			}
			chosen.push(node);
			visit(position + 1, [compressed, uncompressed], new Set([...paid, ...names]));
			chosen.pop();
		}
	};
	visit(0, free, new Set());
	return best;
}

/** Uses the cheapest of the expressions that are equal by the constraints of the table. */
export function substituteColumns(select: SelectQuery, metadata: TableMetadata, columnSizes: ReadonlyMap<string, ColumnSize>): void {
	if (!columnSizes.size) return;
	const { graph } = knowledgeOf(metadata);
	for (const node of select.select) node.alias = aliasOrColumnName(node);

	const forAll = (change: (node: Expression, isSelect: boolean) => Expression): void => {
		if (select.where) select.where = change(select.where, false);
		if (select.prewhere) select.prewhere = change(select.prewhere, false);
		select.select = select.select.map((node) => change(node, true));
		if (select.having) select.having = change(select.having, false);
	};

	/** Expressions with others that are equal: the component and the name that they had. */
	const replaced = new Map<Expression, { readonly component: number; readonly name: string }>();
	const other = new Set<string>();
	forAll((root) => {
		const changed = rewrite(
			root,
			(node) => {
				const component = graph.componentOf(node);
				if (component === undefined) return node;
				const place: Expression = { kind: "identifier", parts: [`__component_${component}`] };
				replaced.set(place, { component, name: aliasOrColumnName(node) });
				return place;
			},
			{ subqueries: true },
		);
		for (const node of identifiersOf(changed)) if (!replaced.has(node)) other.add(nameOf(node));
		return changed;
	});

	const prices = new Map<string, Price>();
	for (const [name, { compressed, uncompressed }] of columnSizes) prices.set(name, [compressed + pricePerColumn, uncompressed]);
	for (const name of primaryKeyColumns(metadata)) prices.set(name, priceOfKey);
	for (const name of other) prices.set(name, free);

	const used = [...new Set([...replaced.values()].map(({ component }) => component))].sort((a, b) => a - b);
	const chosen = chooseCheapest(
		used.map((component) => graph.components[component]!),
		prices,
	);
	forAll((root, isSelect) =>
		rewrite(
			root,
			(node) => {
				const place = replaced.get(node);
				if (!place) return node;
				const result = cloneNode(chosen[used.indexOf(place.component)]!);
				if (isSelect) result.alias = place.name;
				return result;
			},
			{ bottomUp: true, subqueries: true },
		),
	);
}
