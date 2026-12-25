import { LibcxxMap } from "../../aggregates/hash-map-order.ts";
import { DbError } from "../../common/errors.ts";
import { type Expression, type FunctionCall, formatNode, type LiteralValue } from "../../parser/index.ts";
import { call } from "../tree.ts";
import { compareLiterals, treeHash } from "./literals.ts";
import type { Atom } from "./normal-form.ts";

/** What is known of the order of expressions, given comparisons that always hold. */

export type Relation = "equals" | "not_equals" | "less" | "less_or_equals" | "greater" | "greater_or_equals";

const inverse: Readonly<Record<Relation, Relation>> = {
	equals: "not_equals",
	not_equals: "equals",
	less: "greater_or_equals",
	less_or_equals: "greater",
	greater: "less_or_equals",
	greater_or_equals: "less",
};

/** Relations that make another one certain, other than itself. */
const implied: Readonly<Partial<Record<Relation, readonly Relation[]>>> = {
	less_or_equals: ["less", "equals"],
	greater_or_equals: ["greater", "equals"],
	not_equals: ["greater", "less"],
};

/** Relations that leave another one possible, other than itself. */
const compatible: Readonly<Record<Relation, readonly Relation[]>> = {
	equals: ["less_or_equals", "greater_or_equals"],
	less_or_equals: ["less", "equals", "not_equals"],
	greater_or_equals: ["greater", "equals", "not_equals"],
	less: ["less_or_equals", "not_equals"],
	greater: ["greater_or_equals", "not_equals"],
	not_equals: ["less", "greater", "less_or_equals", "greater_or_equals"],
};

export function relationOf(name: string): Relation | undefined {
	return Object.hasOwn(inverse, name) ? (name as Relation) : undefined;
}

/** What an atom such as `NOT a < b` says about its arguments. */
export function relationOfAtom({ node, negative }: Atom): Relation | undefined {
	const relation = node.kind === "function" ? relationOf(node.name) : undefined;
	return relation && negative ? inverse[relation] : relation;
}

/** Compares constants by value; whole numbers and fractions can be compared. */
function compareValues(a: LiteralValue, b: LiteralValue): number {
	const numberOf = (literal: LiteralValue): number | bigint | undefined => {
		if (literal.type === "bool") return literal.value ? 1n : 0n;
		return "value" in literal && (typeof literal.value === "bigint" || typeof literal.value === "number") ? literal.value : undefined;
	};
	let left = numberOf(a);
	let right = numberOf(b);
	if (left === undefined && a.type === "string" && right !== undefined) left = Number(a.value);
	if (right === undefined && b.type === "string" && left !== undefined) right = Number(b.value);
	if (left !== undefined && right !== undefined) return left < right ? -1 : left > right ? 1 : left >= right ? 0 : Number.NaN;
	if (a.type === b.type) return compareLiterals(a, b);
	if (a.type === "null" || b.type === "null") return Number.NaN;
	throw new DbError("BAD_TYPE_OF_FIELD", `Cannot compare ${a.type} with ${b.type}`);
}

/** `a < b` → `b > a` */
function turnToGreater(node: FunctionCall): FunctionCall {
	const name = { less: "greater", less_or_equals: "greater_or_equals" }[node.name];
	return name ? call(name, node.args[1]!, node.args[0]!) : node;
}

/** Expressions that are equal to each other. */
interface Component {
	readonly nodes: Expression[];
	constant?: LiteralValue;
}

/** An edge from `a` to `b` means `a >= b`, and `a > b` if it is strict. */
interface Edge {
	readonly to: number;
	readonly strict: boolean;
}

/** A constant that is not less, or not greater, than an expression. */
interface Bound {
	readonly value: LiteralValue;
	/** The expression is not equal to it. */
	readonly strict: boolean;
}

/** Puts nodes that can reach each other into the same component. Gives the component of each node. */
function connectedComponents(edges: readonly Edge[][]): { components: number[]; count: number } {
	const visited = new Set<number>();
	const order: number[] = [];
	const visit = (node: number): void => {
		visited.add(node);
		for (const { to } of edges[node]!) if (!visited.has(to)) visit(to);
		order.push(node);
	};
	for (const node of edges.keys()) if (!visited.has(node)) visit(node);

	const sources: number[][] = edges.map(() => []);
	edges.forEach((list, from) => {
		for (const { to } of list) sources[to]!.push(from);
	});
	const components: number[] = [];
	let count = 0;
	const assign = (node: number): void => {
		components[node] = count;
		for (const source of sources[node]!) if (components[source] === undefined) assign(source);
	};
	for (const node of order.reverse()) {
		if (components[node] !== undefined) continue;
		assign(node);
		count++;
	}
	return { components, count };
}

export class ComparisonGraph {
	readonly #components: Component[] = [];
	readonly #byHash = new Map<bigint, number>();
	/** Whether there is a path between two components, and if it is strict. */
	readonly #paths: (boolean | undefined)[][] = [];
	readonly #unequal = new Set<string>();
	readonly #lower: (number | undefined)[] = [];
	readonly #upper: (number | undefined)[] = [];

	/** Takes comparisons such as `a < b` that are true for all rows. */
	constructor(conditions: readonly FunctionCall[]) {
		const comparisons = conditions.map(turnToGreater);
		const nodes: Expression[] = [];
		const edges: Edge[][] = [];
		const positions = new LibcxxMap<number>((hash) => BigInt(hash) >> 64n);
		const positionOf = (node: Expression): number => {
			const hash = treeHash(node);
			let position = positions.get(hash);
			if (position === undefined) {
				position = nodes.push(node) - 1;
				edges.push([]);
				positions.add(hash, position);
			}
			return position;
		};
		for (const { name, args } of comparisons) {
			if (args.length !== 2) continue;
			const left = positionOf(args[0]!);
			const right = positionOf(args[1]!);
			if (name === "not_equals") continue;
			edges[left]!.push({ to: right, strict: name === "greater" });
			if (name === "equals") edges[right]!.push({ to: left, strict: false });
		}

		const { components, count } = connectedComponents(edges);
		for (let i = 0; i < count; i++) this.#components.push({ nodes: [] });
		for (const [hash, position] of positions.entries()) {
			const component = components[position]!;
			this.#byHash.set(hash as bigint, component);
			this.#components[component]!.nodes.push(nodes[position]!);
		}
		for (const component of this.#components) {
			const constant = component.nodes.find(({ kind }) => kind === "literal");
			if (constant?.kind === "literal") component.constant = constant.value;
		}
		this.#findPaths(edges.flatMap((list, from) => list.map(({ to, strict }) => [components[from]!, components[to]!, strict] as const)));
		this.#findBounds();
		this.#findUnequal(comparisons);
	}

	#findPaths(edges: readonly (readonly [from: number, to: number, strict: boolean])[]): void {
		const size = this.#components.length;
		const paths = this.#paths;
		const add = (from: number, to: number, strict: boolean): void => {
			paths[from]![to] = paths[from]![to] || strict;
		};
		for (let i = 0; i < size; i++) paths.push(new Array(size).fill(undefined));
		for (let i = 0; i < size; i++) add(i, i, false);
		for (const [from, to, strict] of edges) add(from, to, strict);
		this.#components.forEach(({ constant: left }, from) => {
			this.#components.forEach(({ constant: right }, to) => {
				if (from !== to && left && right && compareValues(left, right) > 0) add(from, to, true);
			});
		});
		for (let middle = 0; middle < size; middle++) {
			for (let from = 0; from < size; from++) {
				const first = paths[from]![middle];
				if (first === undefined) continue;
				for (let to = 0; to < size; to++) {
					const second = paths[middle]![to];
					if (second !== undefined) add(from, to, first || second);
				}
			}
		}
	}

	#findBounds(): void {
		const constant = (position: number): LiteralValue => this.#components[position]!.constant!;
		this.#paths.forEach((list, from) => {
			list.forEach((strict, to) => {
				if (strict === undefined) return;
				if (this.#components[to]!.constant) {
					const known = this.#lower[from];
					const order = known === undefined ? 1 : compareValues(constant(to), constant(known));
					if (order > 0 || (order === 0 && strict)) this.#lower[from] = to;
				}
				if (this.#components[from]!.constant) {
					const known = this.#upper[to];
					const order = known === undefined ? -1 : compareValues(constant(from), constant(known));
					if (order < 0 || (order === 0 && strict)) this.#upper[to] = from;
				}
			});
		});
	}

	#findUnequal(comparisons: readonly FunctionCall[]): void {
		for (const node of comparisons) {
			if (node.name !== "not_equals" && node.name !== "greater") continue;
			const left = this.#byHash.get(treeHash(node.args[0]!))!;
			const right = this.#byHash.get(treeHash(node.args[1]!))!;
			if (left === right) {
				throw new DbError(
					"VIOLATED_CONSTRAINT",
					`Found expression '${formatNode(node)}', but its arguments considered equal according to constraints`,
				);
			}
			this.#unequal.add(`${left} ${right}`).add(`${right} ${left}`);
		}
	}

	/** The groups of equal expressions. */
	get components(): readonly (readonly Expression[])[] {
		return this.#components.map(({ nodes }) => nodes);
	}

	/** Position in {@link components}. */
	componentOf(node: Expression): number | undefined {
		return this.#byHash.get(treeHash(node));
	}

	/** A constant that is always equal to the expression. */
	constantFor(node: Expression): Expression | undefined {
		const component = this.componentOf(node);
		const value = component === undefined ? undefined : this.#components[component]!.constant;
		return value && { kind: "literal", value };
	}

	#boundOf(node: Expression, isUpper: boolean): Bound | undefined {
		if (node.kind === "literal") return { value: node.value, strict: false };
		const component = this.componentOf(node);
		const constant = component === undefined ? undefined : (isUpper ? this.#upper : this.#lower)[component];
		if (component === undefined || constant === undefined) return undefined;
		const strict = isUpper ? this.#paths[constant]![component]! : this.#paths[component]![constant]!;
		return { value: this.#components[constant]!.constant!, strict };
	}

	/** What is known about two expressions. */
	compare(left: Expression, right: Expression): Relation | undefined {
		const from = this.componentOf(left);
		const to = this.componentOf(right);
		if (from === undefined || to === undefined) return this.#compareBounds(left, right);
		if (from === to) return "equals";
		const isUnequal = this.#unequal.has(`${from} ${to}`);
		const path = this.#paths[from]![to];
		if (path !== undefined) return path || isUnequal ? "greater" : "greater_or_equals";
		const back = this.#paths[to]![from];
		if (back !== undefined) return back || isUnequal ? "less" : "less_or_equals";
		return isUnequal ? "not_equals" : undefined;
	}

	#compareBounds(left: Expression, right: Expression): Relation | undefined {
		let result: Relation | undefined;
		const least = this.#boundOf(left, false);
		const greatest = this.#boundOf(right, true);
		if (least && greatest) {
			const order = compareValues(least.value, greatest.value);
			if (order > 0) result = "greater";
			else if (order === 0) result = least.strict || greatest.strict ? "greater" : "greater_or_equals";
		}
		const leftGreatest = this.#boundOf(left, true);
		const rightLeast = this.#boundOf(right, false);
		if (leftGreatest && rightLeast) {
			const order = compareValues(leftGreatest.value, rightLeast.value);
			if (order < 0) result = "less";
			else if (order === 0) result = leftGreatest.strict || rightLeast.strict ? "less" : "less_or_equals";
		}
		return result;
	}

	isPossible(relation: Relation | undefined, left: Expression, right: Expression): boolean {
		const known = this.compare(left, right);
		return !relation || !known || relation === known || compatible[relation].includes(known);
	}

	isAlways(relation: Relation | undefined, left: Expression, right: Expression): boolean {
		const known = this.compare(left, right);
		if (!relation || !known) return false;
		return relation === known || (implied[relation]?.includes(known) ?? false);
	}
}
