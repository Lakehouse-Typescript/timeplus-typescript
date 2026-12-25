import { DbError } from "../../../common/errors.ts";
import { ComparisonGraph, relationOf, relationOfAtom } from "../../../interpreter/rewrite/comparison-graph.ts";
import { type Atom, type Group, moveNotIntoFunction, NormalForm } from "../../../interpreter/rewrite/normal-form.ts";
import { call } from "../../../interpreter/tree.ts";
import { cloneNode, type Expression, type FunctionCall, type SelectQuery } from "../../../parser/index.ts";
import type { ConstraintDescription, IndexDescription } from "../../table.ts";
import type { HypothesisGranule } from "./hypothesis.ts";

function normalForm(expression: Expression): NormalForm {
	const form = NormalForm.of(expression);
	if (form) return form;
	throw new DbError(
		"TOO_MANY_TEMPORARY_COLUMNS",
		"Cannot convert expression '{}' to CNF, because it produces to many clauses.Size of boolean formula in CNF can be exponential of size of source formula.",
	);
}

/** Comparisons that must hold for an expression to be true. */
const comparisonsOf = (expression: Expression): FunctionCall[] =>
	normalForm(expression)
		.groups.filter(({ length }) => length === 1)
		.map(([atom]) => moveNotIntoFunction(atom!).node)
		.filter((node): node is FunctionCall => node.kind === "function" && relationOf(node.name) !== undefined);

/** What all hypotheses of a granule together say about a query, along with constraints that are assumed to hold. */
export class HypothesisCondition {
	readonly #groups: readonly Group[];
	readonly #assumed: readonly FunctionCall[];
	readonly #hypotheses: readonly (readonly FunctionCall[])[];
	readonly #answers = new Map<string, boolean>();

	constructor(indexes: readonly IndexDescription[], constraints: readonly ConstraintDescription[], query: SelectQuery | undefined) {
		const conditions = [query?.where, query?.prewhere].filter((condition) => condition !== undefined).map((node) => cloneNode(node));
		this.#groups = conditions.length > 0 ? normalForm(conditions.length > 1 ? call("and", ...conditions) : conditions[0]!).groups : [];
		this.#assumed = constraints.filter(({ mode }) => mode === "assume").flatMap(({ definition }) => comparisonsOf(definition.expression));
		this.#hypotheses = indexes.map(({ expressions }) => comparisonsOf(expressions[0]!));
	}

	/** Takes the answers of all indexes for one granule. */
	mayBeTrue(granule: readonly HypothesisGranule[]): boolean {
		const key = granule.map(Number).join("");
		let answer = this.#answers.get(key);
		if (answer === undefined) {
			const graph = new ComparisonGraph([...this.#assumed, ...this.#hypotheses.flatMap((list, i) => (granule[i] ? list : []))]);
			// Nothing is known about conditions that are not comparisons. Proton takes them for false, and loses rows.
			const isPossible = (atom: Atom): boolean => {
				const relation = relationOfAtom(atom);
				return !relation || atom.node.kind !== "function" || graph.isPossible(relation, atom.node.args[0]!, atom.node.args[1]!);
			};
			answer = this.#groups.every((group) => group.some(isPossible));
			this.#answers.set(key, answer);
		}
		return answer;
	}
}
