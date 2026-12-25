import { DbError } from "../../common/errors.ts";
import { cloneNode, type Expression } from "../../parser/index.ts";
import { call } from "../tree.ts";
import { treeHash } from "./literals.ts";
import { visitChildren } from "./walk.ts";

/** Conditions as `(a OR b) AND (NOT c OR d) AND …` (conjunctive normal form). */

/** A condition without `and`, `or` and `not`. */
export interface Atom {
	readonly negative: boolean;
	readonly node: Expression;
	readonly hash: bigint;
}

/** Atoms with `OR` between them, sorted and each once. */
export type Group = readonly Atom[];

export function makeAtom(node: Expression, negative = false): Atom {
	return { negative, node, hash: treeHash(node) };
}

function compareAtoms(a: Atom, b: Atom): number {
	if (a.hash !== b.hash) return a.hash < b.hash ? -1 : 1;
	return Number(a.negative) - Number(b.negative);
}

function compareGroups(a: Group, b: Group): number {
	for (let i = 0; i < a.length && i < b.length; i++) {
		const order = compareAtoms(a[i]!, b[i]!);
		if (order) return order;
	}
	return a.length - b.length;
}

function sortUnique<T>(list: readonly T[], compare: (a: T, b: T) => number): T[] {
	return [...list].sort(compare).filter((element, i, sorted) => i === 0 || compare(sorted[i - 1]!, element) !== 0);
}

export function makeGroup(atoms: readonly Atom[]): Group {
	return sortUnique(atoms, compareAtoms);
}

/** Forms with more atoms than this, and than 20 times as many as before, are not made. */
const maxAtoms = 200;
const maxGrowth = 20;

type Logic = "and" | "or";

function isCall(node: Expression, name: string) {
	return node.kind === "function" && node.name === name ? node : undefined;
}

function countAtoms(node: Expression): number {
	if (node.kind === "identifier" || node.kind === "literal") return 1;
	if (node.kind === "function" && !/^(and|or|not)$/.test(node.name)) return 1;
	let count = 0;
	visitChildren(node, {
		expression: (child) => {
			count += countAtoms(child);
			return child;
		},
	});
	return count;
}

/** `and(a, b, c)` → `and(and(a, b), c)` */
function splitLogic(node: Expression): Expression {
	if (node.kind !== "function") return node;
	if (node.name === "and" || node.name === "or") {
		if (node.args.length < 2) throw new DbError("INCORRECT_QUERY", "Bad AND or OR function. Expected at least 2 arguments");
		return node.args.map(splitLogic).reduce((left, right) => call(node.name, left, right));
	}
	if (node.name === "not") node.args = node.args.map(splitLogic);
	return node;
}

/** Brings `not` down to the atoms. */
function pushNot(node: Expression, negate: boolean): Expression {
	const logic = isCall(node, "and") ?? isCall(node, "or");
	if (logic) {
		const name: Logic = (logic.name === "and") === negate ? "or" : "and";
		return call(name, ...logic.args.map((child) => pushNot(child, negate)));
	}
	const not = isCall(node, "not");
	if (not) {
		if (not.args.length !== 1) throw new DbError("INCORRECT_QUERY", "Bad NOT function. Expected 1 argument");
		return pushNot(not.args[0]!, !negate);
	}
	return negate ? call("not", node) : node;
}

/** Brings `or` below `and`: `a OR (b AND c)` → `(a OR b) AND (a OR c)`. Gives nothing if the result is too long. */
function pushOr(node: Expression, atoms: number, most: number): Expression | undefined {
	if (atoms > most) return undefined;
	const logic = isCall(node, "and") ?? isCall(node, "or");
	if (!logic) return node;
	for (const [i, child] of logic.args.entries()) {
		const changed = pushOr(child, atoms, most);
		if (!changed) return undefined;
		logic.args[i] = changed;
	}
	if (logic.name === "and") return node;
	const position = logic.args.findLastIndex((child) => isCall(child, "and"));
	if (position < 0) return node;
	const other = logic.args[1 - position]!;
	const [first, second] = isCall(logic.args[position]!, "and")!.args as [Expression, Expression];
	return pushOr(call("and", call("or", cloneNode(other), first), call("or", other, second)), atoms + countAtoms(other), most);
}

function collectGroups(node: Expression, groups: Group[], group: Atom[]): void {
	if (node.kind === "function" && node.name === "and") {
		for (const child of node.args) {
			const inner: Atom[] = [];
			collectGroups(child, groups, inner);
			if (inner.length) groups.push(makeGroup(inner));
		}
	} else if (node.kind === "function" && node.name === "or") {
		for (const child of node.args) collectGroups(child, groups, group);
	} else if (node.kind === "function" && node.name === "not") group.push(makeAtom(node.args[0]!, true));
	else group.push(makeAtom(node));
}

const withoutNot: Readonly<Record<string, string>> = {
	not_equals: "equals",
	greater_or_equals: "less",
	greater: "less_or_equals",
	not_in: "in",
	not_like: "like",
	not_empty: "empty",
};
const opposites = { ...withoutNot, ...Object.fromEntries(Object.entries(withoutNot).map(([name, inverse]) => [inverse, name])) };

function invert(atom: Atom, names: Readonly<Record<string, string>>): Atom {
	const { node, negative } = atom;
	if (node.kind !== "function") return atom;
	const name = Object.hasOwn(names, node.name) ? names[node.name] : undefined;
	return name === undefined ? atom : makeAtom({ ...node, name }, !negative);
}

/** `NOT a = b` → `a != b` */
export function moveNotIntoFunction(atom: Atom): Atom {
	return atom.negative ? invert(atom, opposites) : atom;
}

/** A condition in this form. Changes give a new one. */
export class NormalForm {
	/** Sorted and each once. */
	readonly groups: readonly Group[];

	constructor(groups: readonly Group[]) {
		this.groups = sortUnique(groups, compareGroups);
	}

	/** Gives nothing if the form would be too long. */
	static of(condition: Expression): NormalForm | undefined {
		const atoms = countAtoms(condition);
		const node = pushOr(pushNot(splitLogic(cloneNode(condition)), false), atoms, Math.max(maxAtoms, atoms * maxGrowth));
		if (!node) return undefined;
		const groups: Group[] = [];
		const group: Atom[] = [];
		collectGroups(node, groups, group);
		if (group.length) groups.push(makeGroup(group));
		return new NormalForm(groups);
	}

	/** Leaves out groups that are always true. */
	filterGroups(isNeeded: (group: Group) => boolean): NormalForm {
		return new NormalForm(this.groups.filter(isNeeded));
	}

	/** Leaves out atoms that are always false. If a group has no others, the whole condition is false. */
	filterAtoms(isPossible: (atom: Atom) => boolean): NormalForm {
		const groups = this.groups.map((group) => group.filter(isPossible));
		if (groups.every((group) => group.length)) return new NormalForm(groups);
		return new NormalForm([[makeAtom({ kind: "literal", value: { type: "uint64", value: 0n } })]]);
	}

	mapAtoms(change: (atom: Atom) => Atom): NormalForm {
		return new NormalForm(this.groups.map((group) => makeGroup(group.map(change))));
	}

	/** `a != b` → `NOT a = b`, `a > b` → `NOT a <= b`, so that opposites are easy to find. */
	moveNotOutOfFunctions(): NormalForm {
		return this.mapAtoms((atom) => invert(atom, withoutNot));
	}

	moveNotIntoFunctions(): NormalForm {
		return this.mapAtoms(moveNotIntoFunction);
	}

	/** `(a OR b) AND (NOT a OR b)` → `b` */
	reduce(): NormalForm {
		let form: NormalForm = this;
		for (;;) {
			const next = form.#reduceOnce();
			if (next.#equals(form)) break;
			form = next;
		}
		const isPart = (part: Group, group: Group): boolean =>
			part.length < group.length && part.every((atom) => group.some((other) => compareAtoms(atom, other) === 0));
		return new NormalForm(form.groups.filter((group) => !form.groups.some((other) => isPart(other, group))));
	}

	#reduceOnce(): NormalForm {
		const has = (group: Group): boolean => this.groups.some((other) => compareGroups(group, other) === 0);
		const groups = this.groups.map((group) => {
			for (const [i, atom] of group.entries()) {
				const rest = group.toSpliced(i, 1);
				if (has(makeGroup([...rest, { ...atom, negative: !atom.negative }]))) return rest;
			}
			return group;
		});
		return new NormalForm(groups);
	}

	#equals({ groups }: NormalForm): boolean {
		return groups.length === this.groups.length && groups.every((group, i) => compareGroups(group, this.groups[i]!) === 0);
	}

	/** Gives nothing if there is no group. */
	toExpression(): Expression | undefined {
		const groups = this.groups
			.filter((group) => group.length)
			.map((group) => {
				const atoms = group.map(({ negative, node }) => (negative ? call("not", cloneNode(node)) : cloneNode(node)));
				return atoms.length === 1 ? atoms[0]! : call("or", ...atoms);
			});
		return groups.length < 2 ? groups[0] : call("and", ...groups);
	}
}
