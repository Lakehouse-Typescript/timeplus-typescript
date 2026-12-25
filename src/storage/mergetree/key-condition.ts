import { type Column, ColumnNullable, type Value } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { findFunction } from "../../functions/function.ts";
import type { ActionNode, ActionsDag } from "../../interpreter/actions.ts";
import { castColumn } from "../../interpreter/cast.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { convertValue } from "../../interpreter/convert-value.ts";
import { inFunctions } from "../../interpreter/set.ts";
import {
	type DataType,
	isArray,
	isDateTime,
	isDecimal,
	isInteger,
	isLowCardinality,
	isMap,
	isNullable,
	isStringOrFixedString,
	isTuple,
	makeNullableSafe,
	removeLowCardinality,
	removeNullable,
	tryLeastSupertype,
	types,
} from "../../types/index.ts";
import { type Bound, compareBounds, isValue, Range } from "./fields.ts";
import {
	ANYTHING,
	atomsOf,
	buildCondition,
	CAN_BE_FALSE,
	CAN_BE_TRUE,
	type Condition,
	constantOf,
	constantTruth,
	type FilterNode,
	filterNode,
	type IndexSets,
	invert,
	isUseless,
	judge,
	legacyModuloName,
	type Outcome,
	outcome,
	pushInversion,
	unknown,
} from "./filter-tree.ts";
import { applyChain, FunctionStep } from "./function-chain.ts";
import { type KeyPosition, KeySetIndex } from "./key-set-index.ts";
import { mortonRectangles } from "./morton.ts";

interface AtomBase {
	/** Number of the column in the key. */
	readonly key: number;
	/** The condition is the opposite of what it says. */
	readonly negated: boolean;
	readonly steps: readonly FunctionStep[];
}

/** Something that a key can answer. */
type KeyAtom =
	| (AtomBase & {
			readonly kind: "range";
			readonly range: Range;
			/** Type of the values of the range. */
			readonly type: DataType;
			/** The range is about this argument of `morton_encode` and not about the key itself. */
			readonly argument?: number | undefined;
	  })
	| (AtomBase & { readonly kind: "is_null" })
	| (AtomBase & { readonly kind: "set"; readonly set: KeySetIndex })
	| (AtomBase & { readonly kind: "arguments"; readonly ranges: readonly Range[]; readonly type: DataType });

/** The beginning that all texts have which match a pattern of `LIKE`. With `exact`, only if nothing but the beginning matters. */
function prefixOfPattern(pattern: string, exact: boolean): string {
	let prefix = "";
	for (let i = 0; i < pattern.length; i++) {
		const character = pattern[i]!;
		if (character === "%" || character === "_") return exact && !/^%*$/.test(pattern.slice(i)) ? "" : prefix;
		if (character === "\\" && ++i === pattern.length) break;
		prefix += pattern[i]!;
	}
	return exact ? "" : prefix;
}

/** The beginning that all texts have which match a regular expression such as `^abc.*`. */
function prefixOfRegexp(regexp: string): string {
	if (regexp.length <= 1 || regexp[0] !== "^" || regexp.includes("|")) return "";
	let prefix = "";
	for (let i = 1; i < regexp.length; i++) {
		const character = regexp[i]!;
		if (character === "\\") {
			i++;
			if (i === regexp.length || !"|()^$.[?*+{".includes(regexp[i]!)) break;
			prefix += regexp[i]!;
		} else if ("\0([^$.+".includes(character)) break;
		else if ("{?*".includes(character)) return prefix.slice(0, -1);
		else prefix += character;
	}
	return prefix;
}

/** All texts that start with a prefix. */
function rangeOfPrefix(prefix: string): Range | undefined {
	if (prefix === "") return undefined;
	const end = prefix.replace(/\xff+$/, "");
	if (end === "") return Range.from(prefix, true, false, types.string);
	const next = end.slice(0, -1) + String.fromCharCode(end.charCodeAt(end.length - 1) + 1);
	return Range.between(prefix, true, next, false, types.string);
}

/** What a comparison of a column with a constant says about the column. */
const comparisons: Record<string, (value: Value, type: DataType) => Range | undefined> = {
	equals: (value) => Range.point(value),
	less: (value, type) => Range.upTo(value, false, false, type),
	greater: (value, type) => Range.from(value, false, false, type),
	less_or_equals: (value, type) => Range.upTo(value, true, false, type),
	greater_or_equals: (value, type) => Range.from(value, true, false, type),
	like: (value) => (typeof value === "string" ? rangeOfPrefix(prefixOfPattern(value, false)) : undefined),
	starts_with: (value) => (typeof value === "string" ? rangeOfPrefix(value) : undefined),
	match: (value) => (typeof value === "string" ? rangeOfPrefix(prefixOfRegexp(value)) : undefined),
};
/** Conditions that are the opposite of others. They must not be widened. */
const negations: Record<string, (value: Value, type: DataType) => Range | undefined> = {
	not_equals: comparisons.equals!,
	not_like: (value) => (typeof value === "string" ? rangeOfPrefix(prefixOfPattern(value, true)) : undefined),
};
/** The same condition with its sides exchanged; nothing for conditions that need the column on the left. */
const mirrored: Record<string, string> = {
	equals: "equals",
	not_equals: "not_equals",
	less: "greater",
	greater: "less",
	less_or_equals: "greater_or_equals",
	greater_or_equals: "less_or_equals",
};
const widened: Record<string, string> = { less: "less_or_equals", greater: "greater_or_equals" };

/** Functions that read a date from a text. A constant that is no date must not be an error. */
const dateParsers = new Set([
	"to_date",
	"to_date32",
	"to_datetime",
	"to_datetime64",
	"parse_datetime_best_effort_us",
	"parse_datetime32_best_effort",
	"parse_datetime64_best_effort",
	"parse_datetime",
	"parse_datetime_in_joda_syntax",
]);

const isNativeInteger = (type: DataType): boolean => type.id === "bool" || (isInteger(type) && !/(128|256)$/.test(type.id));

/** True if a cast keeps all values apart and never fails. */
export function isSafeCast(from: DataType, to: DataType): boolean {
	const target = removeNullable(removeLowCardinality(to));
	if (from.equals(target)) return true;
	if (isNullable(from))
		return to !== target && removeLowCardinality(to).id === "nullable" ? isSafeCast(from.nested, target) : target.id === "string";
	if (isLowCardinality(from)) return isSafeCast(from.nested, target);
	const width = (type: DataType): number => (type.id === "bool" ? 8 : Number(/\d+$/.exec(type.id)?.[0]));
	if (isInteger(from) || from.id === "bool") {
		const isUnsigned = (type: DataType): boolean => type.id === "bool" || type.id.startsWith("uint");
		if ((isInteger(target) || target.id === "bool") && isUnsigned(from) === isUnsigned(target) && width(target) >= width(from)) return true;
		return target.id === "string";
	}
	if (isDecimal(from) && isDecimal(target)) return from.precision <= target.precision && from.scale <= target.scale;
	if (isArray(from) && isArray(target)) return isSafeCast(from.nested, target.nested);
	if (isMap(from) && isMap(target)) return isSafeCast(from.key, target.key) && isSafeCast(from.value, target.value);
	if (isMap(from) && isArray(target)) return isSafeCast(from.nested, target);
	if (isTuple(from) && isTuple(target)) {
		return from.elements.length === target.elements.length && from.elements.every((type, i) => isSafeCast(type, target.elements[i]!));
	}
	if (from.id === "float32" && target.id === "float64") return true;
	if (from.id === "uuid" && target.id === "uint128") return true;
	if (from.id === "ipv4" && (target.id === "uint32" || target.id === "uint64")) return true;
	return target.id === "string" && !["string", "json", "interval", "aggregate_function", "nothing", "variant", "dynamic"].includes(from.id);
}

/** `morton_encode(x, y)` as a column of the key. */
interface Curve {
	readonly key: number;
	readonly arguments: readonly string[];
}

interface KeyColumn {
	readonly key: number;
	readonly type: DataType;
	readonly steps: readonly FunctionStep[];
	readonly argument?: number | undefined;
}

export interface KeyConditionOptions {
	/** The key has just one value in what is checked, as that of a partition has. More can be said then. */
	readonly singlePoint?: boolean;
}

/** The condition of a query, as far as the values of a key can answer it. */
export class KeyCondition {
	/** The condition in terms of the key. `system.numbers` works out its ranges from it. */
	readonly condition: Condition<KeyAtom>;
	readonly keys: readonly string[];
	/** Rows for which the key says yes need not meet the condition. */
	relaxed = false;
	readonly #types: readonly DataType[];
	readonly #singlePoint: boolean;

	private constructor(keys: readonly string[], types: readonly DataType[], singlePoint: boolean, condition: Condition<KeyAtom>) {
		this.keys = keys;
		this.#types = types;
		this.#singlePoint = singlePoint;
		this.condition = condition;
	}

	/** `actions` computes the columns `keys` of the key. */
	static make(
		filter: ActionsDag | undefined,
		keys: readonly string[],
		actions: ActionsDag,
		sets: IndexSets,
		context: QueryContext,
		options: KeyConditionOptions = {},
	): Promise<KeyCondition> {
		return sets.build(() => {
			const builder = new KeyConditionBuilder(keys, actions, sets, context, options.singlePoint ?? false);
			const tree = filter && pushInversion(filterNode(filter.outputs[0]!));
			const condition = tree ? joinArguments(buildCondition(tree, (node) => builder.atom(node))) : unknown;
			const result = new KeyCondition(builder.keys, builder.types, builder.singlePoint, condition);
			result.relaxed = builder.relaxed || !tree || hasLoosePart(condition);
			return result;
		});
	}

	/** The same condition, and also that a column of the key is in a range. Undefined if the key does not have the column. */
	restrict(name: string, range: Range): KeyCondition | undefined {
		const key = this.keys.indexOf(name);
		if (key < 0) return undefined;
		const atom: KeyAtom = { kind: "range", key, negated: false, steps: [], range, type: this.#types[key]! };
		const condition: Condition<KeyAtom> = { kind: "and", left: this.condition, right: { kind: "atom", atom } };
		const result = new KeyCondition(this.keys, this.#types, this.#singlePoint, condition);
		result.relaxed = this.relaxed;
		return result;
	}

	/** The key cannot leave out anything. */
	get isUseless(): boolean {
		return isUseless(this.condition);
	}

	/** A part of the condition cannot be answered, or nothing at all is left out. */
	get hasUnknown(): boolean {
		return hasUnknown(this.condition) || this.isUseless;
	}

	get isNever(): boolean {
		return truth(this.condition) === false;
	}

	#check(atom: KeyAtom, ranges: readonly Range[]): Outcome {
		const range = ranges[atom.key]!;
		let result: Outcome;
		switch (atom.kind) {
			case "range": {
				if (atom.argument !== undefined) return ANYTHING;
				const mapped = applyChain(range, atom.steps, this.#singlePoint);
				if (!mapped) return ANYTHING;
				result = outcome(atom.range.intersects(mapped), !atom.range.contains(mapped));
				break;
			}
			case "is_null":
				result = invert(outcome(Range.notNull.intersects(range), !Range.notNull.contains(range)));
				break;
			case "set":
				result = atom.set.check(ranges, this.#singlePoint);
				break;
			case "arguments":
				return checkArguments(atom.ranges, range, this.#types[atom.key]!);
		}
		return atom.negated ? invert(result) : result;
	}

	/** Checks the condition for all rows whose key is in the given ranges, one for each column. */
	checkRanges(ranges: readonly Range[]): Outcome {
		return judge(this.condition, (atom) => this.#check(atom, ranges));
	}

	/**
	 * Checks the condition for all rows between two values of the key, which may be the start of it only. Stops when the
	 * result cannot change any more; `start` has what does not matter.
	 */
	checkBetween(left: readonly Bound[], right: readonly Bound[], start: Outcome = 0): Outcome {
		const ranges = left.map((_, i) => Range.all(isNullable(removeLowCardinality(this.#types[i]!))));
		return this.#checkPart(left, right, true, true, ranges, 0, start);
	}

	mayBeTrueBetween(left: readonly Bound[], right: readonly Bound[]): boolean {
		return (this.checkBetween(left, right, CAN_BE_FALSE) & CAN_BE_TRUE) !== 0;
	}

	/**
	 * Values of the key between two tuples make several boxes: for `(1, 5) … (3, 7)` these are `1 × 5 …`, `2 × all` and `3 × … 7`.
	 */
	#checkPart(
		left: readonly Bound[],
		right: readonly Bound[],
		hasLeft: boolean,
		hasRight: boolean,
		ranges: Range[],
		prefix: number,
		start: Outcome,
	): Outcome {
		const size = left.length;
		if (hasLeft && hasRight) {
			while (prefix < size && compareBounds(left[prefix]!, right[prefix]!) === 0) {
				ranges[prefix] = Range.point(left[prefix]!);
				prefix++;
			}
		}
		if (prefix === size) return this.checkRanges(ranges);
		const type = this.#types[prefix]!;
		const isLast = prefix + 1 === size;
		const withNull = isNullable(removeLowCardinality(type));
		if (hasLeft && hasRight) ranges[prefix] = Range.between(left[prefix]!, isLast, right[prefix]!, isLast, type);
		else if (hasLeft) ranges[prefix] = Range.from(left[prefix]!, isLast, withNull, type);
		else ranges[prefix] = Range.upTo(right[prefix]!, isLast, withNull, type);
		if (isLast) return this.checkRanges(ranges);
		for (let i = prefix + 1; i < size; i++) ranges[i] = Range.all(isNullable(removeLowCardinality(this.#types[i]!)));

		let result = start | this.checkRanges(ranges);
		if (result !== ANYTHING && hasLeft) {
			ranges[prefix] = Range.point(left[prefix]!);
			result |= this.#checkPart(left, right, true, false, ranges, prefix + 1, start);
		}
		if (result !== ANYTHING && hasRight) {
			ranges[prefix] = Range.point(right[prefix]!);
			result |= this.#checkPart(left, right, false, true, ranges, prefix + 1, start);
		}
		return result;
	}

	/** True if the condition is met by one run of rows in the order of the key, so that its ends can be searched for. */
	get isOneRange(): boolean {
		const [point, range, anything] = [0, 1, 2];
		const known: number[] = this.keys.map(() => anything);
		const visit = (condition: Condition<KeyAtom>): boolean => {
			switch (condition.kind) {
				case "unknown":
					return true;
				case "and":
					return visit(condition.left) && visit(condition.right);
				case "atom": {
					const { atom } = condition;
					if (atom.negated || atom.steps.length > 0) return false;
					if (atom.kind === "set" && atom.set.size === 1 && !atom.set.hasSteps) known[atom.key] = point;
					else if (atom.kind === "range" && atom.argument === undefined) {
						if (compareBounds(atom.range.left, atom.range.right) === 0) known[atom.key] = point;
						else if (known[atom.key] !== point) known[atom.key] = range;
					} else return false;
					return true;
				}
				default:
					return false;
			}
		};
		if (!visit(this.condition) || known[0]! > range) return false;
		for (let i = 1; i < known.length; i++) {
			if (known[i]! < known[i - 1]! || (known[i] === range && known[i - 1] === range)) return false;
		}
		return true;
	}

	/** Says for `EXPLAIN` what the condition looks for, and in which columns of the key. */
	describe(): { condition: string; keys: string[] } {
		const { canBeTrue } = describeCondition(this.condition, (atom, negated) => {
			const text = printAtom(atom, this.keys[atom.key]!, this.#types[atom.key]!);
			return { text: negated ? `not(${text})` : text, keys: [atom.key] };
		});
		return { condition: canBeTrue.text, keys: this.keys.filter((_, i) => canBeTrue.keys.includes(i)) };
	}
}

function hasUnknown(condition: Condition<KeyAtom>): boolean {
	if (condition.kind === "unknown") return true;
	if (condition.kind === "not") return hasUnknown(condition.arg);
	return (condition.kind === "and" || condition.kind === "or") && (hasUnknown(condition.left) || hasUnknown(condition.right));
}

const hasLoosePart = (condition: Condition<KeyAtom>): boolean =>
	hasUnknown(condition) || atomsOf(condition).some((atom) => atom.kind === "arguments");

/** The value of a condition if it is the same for all rows. */
function truth(condition: Condition<KeyAtom>): boolean | undefined {
	switch (condition.kind) {
		case "always":
			return condition.value;
		case "not": {
			const value = truth(condition.arg);
			return value === undefined ? undefined : !value;
		}
		case "and":
		case "or": {
			const left = truth(condition.left);
			const right = truth(condition.right);
			const decisive = condition.kind === "or";
			if (left === decisive || right === decisive) return decisive;
			return left === undefined || right === undefined ? undefined : !decisive;
		}
		default:
			return undefined;
	}
}

/** What a condition says, and the columns of the key that are left in it. */
interface Description {
	readonly text: string;
	readonly keys: readonly number[];
}

type Describe = (atom: KeyAtom, negated: boolean) => Description;

const always = (value: boolean): Description => ({ text: String(value), keys: [] });

/** The two conditions, simplified, under which a condition can be true and can be false. */
function describeCondition(condition: Condition<KeyAtom>, print: Describe): { canBeTrue: Description; canBeFalse: Description } {
	const join = (kind: "and" | "or", left: Description, right: Description): Description => {
		const [neutral, decisive] = kind === "and" ? ["true", "false"] : ["false", "true"];
		if (left.text === decisive || right.text === decisive) return always(kind === "or");
		if (left.text === neutral) return right;
		return right.text === neutral ? left : { text: `${kind}(${left.text}, ${right.text})`, keys: [...left.keys, ...right.keys] };
	};
	switch (condition.kind) {
		case "unknown":
			return { canBeTrue: always(true), canBeFalse: always(true) };
		case "always":
			return { canBeTrue: always(condition.value), canBeFalse: always(!condition.value) };
		case "atom":
			return { canBeTrue: print(condition.atom, false), canBeFalse: print(condition.atom, true) };
		case "not": {
			const { canBeTrue, canBeFalse } = describeCondition(condition.arg, print);
			return { canBeTrue: canBeFalse, canBeFalse: canBeTrue };
		}
		case "and":
		case "or": {
			// The last part comes first, as from a stack.
			const right = describeCondition(condition.right, print);
			const left = describeCondition(condition.left, print);
			const other = condition.kind === "and" ? "or" : "and";
			return {
				canBeTrue: join(condition.kind, right.canBeTrue, left.canBeTrue),
				canBeFalse: join(other, right.canBeFalse, left.canBeFalse),
			};
		}
	}
}

function printAtom(atom: KeyAtom, column: string, keyType: DataType): string {
	// Proton writes what comes after the arguments in the same order as what comes before them: `f(g(x), 1)` for `f(g(x, 1))`.
	const calls = atom.steps.toReversed().map((step) => step.text);
	const text = calls.map(([before]) => before).join("") + column + calls.map(([, after]) => after).join("");
	switch (atom.kind) {
		case "range":
			return `(${text}${atom.negated ? " not" : ""} in ${atom.range.print(atom.type)})`;
		case "set":
			return `(${text} ${atom.negated ? "notIn" : "in"} ${atom.set.size}-element set)`;
		case "is_null":
			return `(${text} ${atom.negated ? "isNotNull" : "isNull"})`;
		case "arguments":
			return `(${text} has args in ${atom.ranges.map((range) => range.print(keyType)).join(" × ")})`;
	}
}

/** Puts conditions on both arguments of `morton_encode` together if they are joined by `and`. */
function joinArguments(condition: Condition<KeyAtom>): Condition<KeyAtom> {
	switch (condition.kind) {
		case "atom": {
			const { atom } = condition;
			if (atom.kind !== "range" || atom.argument === undefined || atom.negated) return condition;
			const ranges = [Range.notNull, Range.notNull];
			ranges[atom.argument] = atom.range;
			return { kind: "atom", atom: { kind: "arguments", key: atom.key, negated: false, steps: [], ranges, type: atom.type } };
		}
		case "not":
			return { kind: "not", arg: joinArguments(condition.arg) };
		case "and":
		case "or": {
			const left = joinArguments(condition.left);
			const right = joinArguments(condition.right);
			if (condition.kind === "and" && left.kind === "atom" && right.kind === "atom") {
				const [a, b] = [left.atom, right.atom];
				if (a.kind === "arguments" && b.kind === "arguments" && a.key === b.key) {
					return { kind: "atom", atom: { ...a, ranges: a.ranges.map((range, i) => range.intersect(b.ranges[i]!)) } };
				}
			}
			return { kind: condition.kind, left, right };
		}
		default:
			return condition;
	}
}

function checkArguments(wanted: readonly Range[], key: Range, type: DataType): Outcome {
	const { left, right } = key.shrink(type);
	if (!isValue(left) || !isValue(right)) return ANYTHING;
	let result: Outcome = CAN_BE_FALSE;
	mortonRectangles(BigInt(left as bigint), BigInt(right as bigint), (...rectangle) => {
		let part: Outcome = CAN_BE_TRUE;
		wanted.forEach((range, i) => {
			const [first, last] = rectangle[i]!;
			const found = Range.closed(first, last);
			if (!range.intersects(found)) part &= ~CAN_BE_TRUE;
			if (!range.contains(found)) part |= CAN_BE_FALSE;
		});
		result = ((result | part) & CAN_BE_TRUE) | (result & part & CAN_BE_FALSE);
	});
	return result;
}

/** Looks for conditions on the columns of a key. */
class KeyConditionBuilder {
	readonly keys: string[];
	readonly types: DataType[];
	readonly singlePoint: boolean;
	relaxed = false;
	readonly #actions: ActionsDag;
	readonly #sets: IndexSets;
	readonly #context: QueryContext;
	readonly #parts: ReadonlySet<string>;
	readonly #curves: Curve[] = [];

	constructor(keys: readonly string[], actions: ActionsDag, sets: IndexSets, context: QueryContext, singlePoint: boolean) {
		this.keys = [...new Set(keys)];
		this.types = this.keys.map((name) => this.#typeOf(actions, name));
		this.#actions = actions;
		this.#sets = sets;
		this.#context = context;
		this.singlePoint = singlePoint;
		this.#parts = new Set(actions.nodes.map(({ name }) => name));
		if (!context.settings.bool("analyze_index_with_space_filling_curves")) return;
		for (const node of actions.nodes) {
			if (node.function?.name !== "morton_encode" || node.children.length !== 2) continue;
			if (!node.children.every(({ kind }) => kind === "input")) continue;
			this.#curves.push({ key: this.keys.indexOf(node.name), arguments: node.children.map(({ name }) => name) });
		}
	}

	#typeOf(actions: ActionsDag, name: string): DataType {
		return actions.nodes.find((node) => node.name === name)!.type;
	}

	/** Finds a column of the key in an expression, and the functions around it. */
	#find(node: FilterNode, anyFunction = false): KeyColumn | undefined {
		const key = this.keys.indexOf(node.name);
		if (key >= 0) return { key, type: this.types[key]!, steps: [] };
		for (const curve of this.#curves) {
			const argument = curve.arguments.indexOf(node.name);
			if (argument >= 0) return { key: curve.key, type: this.#typeOf(this.#actions, node.name), steps: [], argument };
		}
		const { args, definition } = node;
		if (node.kind !== "function" || args.length === 0 || args.length > 2) return undefined;
		const isConstant = (arg: FilterNode): boolean => arg.constant !== undefined;
		const first = args.length === 2 && isConstant(args[0]!);
		if (args.length === 2 && !first && !isConstant(args[1]!)) return undefined;
		const inner = this.#find(args[first ? 1 : 0]!, anyFunction);
		if (!inner) return undefined;
		const constant = args.length === 2 ? args[first ? 0 : 1]! : undefined;
		if (constant && constant.constant!.get(0) === null) return undefined;
		if (definition!.deterministicInQuery === false || (!anyFunction && !definition!.monotonicity)) return undefined;
		const step = new FunctionStep(
			definition!,
			inner.type,
			this.#context,
			constant && { column: constant.constant!, type: constant.type, first },
		);
		return { ...inner, type: step.result, steps: [...inner.steps, step] };
	}

	/**
	 * Finds a column of the key that is a function of an expression, and applies the function to a constant that the expression is
	 * compared with: from `time >= x` follows `to_date(time) >= to_date(x)`.
	 */
	#transform(
		names: readonly string[],
		value: Value,
		type: DataType,
		isUsable: (node: ActionNode) => boolean,
	): { key: number; keyType: DataType; value: Value; type: DataType } | undefined {
		const name = names.find((candidate) => this.#parts.has(candidate));
		if (name === undefined || value === null) return undefined;
		for (const node of this.#actions.nodes) {
			const key = this.keys.indexOf(node.name);
			if (key < 0) continue;
			const chain = chainTo(node, name, isUsable);
			if (!chain) continue;
			const result = this.#runChain(chain, value, type);
			return result && { key, keyType: this.types[key]!, ...result };
		}
		return undefined;
	}

	#runChain({ start, calls }: Chain, value: Value, type: DataType): { value: Value; type: DataType } | undefined {
		let from = removeLowCardinality(type);
		let to = removeLowCardinality(start);
		let column = castColumn(from.columnOf([value]), from, to, this.#context, "accurate_or_null").full();
		if (column.isNullAt(0)) return undefined;
		if (column instanceof ColumnNullable && !isNullable(to)) column = column.nested;
		for (const { node, argument } of calls) {
			let definition = node.function!;
			const argumentType = node.children[argument]!.type;
			if (dateParsers.has(definition.name) && isStringOrFixedString(removeNullable(removeLowCardinality(argumentType)))) {
				definition = findFunction(`${definition.name}_or_null`) ?? definition;
			}
			const other = node.children[1 - argument];
			const step = new FunctionStep(
				definition,
				to,
				this.#context,
				node.children.length === 2 ? { column: other!.constant!, type: other!.type, first: argument === 1 } : undefined,
			);
			column = step.runColumn(column, 1);
			from = to;
			to = step.result;
			if (column.isNullAt(0)) return undefined;
		}
		return { value: column.get(0), type: to };
	}

	#set(node: FilterNode, negated: boolean): KeyAtom | undefined {
		const [left, right] = node.args as [FilterNode, FilterNode];
		const elements = left.function === "tuple_cast" && left.args.length > 1 ? left.args : [left];
		const positions: KeyPosition[] = [];
		const keyTypes: DataType[] = [];
		elements.forEach((element, i) => {
			const found = this.#find(element);
			if (!found || found.argument !== undefined) return;
			positions.push({ key: found.key, element: i, steps: found.steps });
			keyTypes.push(found.type);
		});
		if (positions.length === 0 || !right.set) return undefined;
		const setTypes = right.set.types;
		if (positions.some(({ element }) => element >= setTypes.length)) return undefined;
		const columns = this.#sets.get(right.set)?.elements?.slice();
		if (!columns) return undefined;
		for (let i = 0; i < positions.length; i++) {
			const { element } = positions[i]!;
			const converted = this.#castSet(columns[element]!, setTypes[element]!, keyTypes[i]!);
			if (!converted) return undefined;
			columns[element] = converted;
		}
		const set = new KeySetIndex(columns, positions);
		if (positions.length < setTypes.length || set.size > 1) this.relaxed = true;
		return { kind: "set", key: Math.max(...positions.map(({ key }) => key)), negated, steps: [], set };
	}

	/** Turns the values of a set into those of a column of the key, and leaves out the ones that the column cannot have. */
	#castSet(column: Column, from: DataType, to: DataType): Column | undefined {
		if (isSafeCast(from, to)) return castColumn(column, from, to, this.#context).full();
		const target = removeLowCardinality(to);
		if (!removeNullable(target).canBeNullable) return undefined;
		let nulls: Uint8Array | undefined;
		let plain = removeLowCardinality(from);
		if (isNullable(plain) && column instanceof ColumnNullable) {
			nulls = column.nulls;
			column = column.nested;
			plain = plain.nested;
		}
		const cast = castColumn(column, plain, to, this.#context, "accurate_or_null").full() as ColumnNullable;
		const mask = cast.nulls.map((failed, row) => (nulls?.[row] || !failed ? 1 : 0));
		const count = mask.reduce((total, flag) => total + flag, 0);
		return (nulls ? cast : cast.nested).filter(mask, count);
	}

	atom(node: FilterNode): KeyAtom | boolean | undefined {
		if (node.kind === "constant") return constantTruth(node);
		const { args } = node;
		const name = node.function;
		if (name === undefined) return undefined;
		if (args.length === 1) {
			if (name !== "is_null" && name !== "is_not_null") return undefined;
			const found = this.#find(args[0]!);
			return found && { kind: "is_null", key: found.key, negated: name === "is_not_null", steps: found.steps };
		}
		if (args.length !== 2) return undefined;
		if (inFunctions.has(name)) return this.#set(node, name.includes("not_"));
		return Object.hasOwn(comparisons, name) || Object.hasOwn(negations, name) ? this.#comparison(node, name) : undefined;
	}

	#comparison(node: FilterNode, name: string): KeyAtom | boolean | undefined {
		if (name === "match") this.relaxed = true;
		const onRight = constantOf(node.args[1]!);
		const constant = onRight ?? constantOf(node.args[0]!);
		if (!constant) return undefined;
		// Nothing is equal to null, nor anything else.
		if (constant.value === null) return false;
		const side = node.args[onRight ? 0 : 1]!;
		const negated = Object.hasOwn(negations, name);
		const isPointSearch = this.singlePoint && name === "equals";
		let value: Value = constant.value;
		let type = constant.type;
		let found = this.#find(side, isPointSearch);
		let isWidened = false;
		if (!found) {
			let moved = negated ? undefined : this.#transform([side.name], value, type, isAlwaysMonotonic);
			if (!moved && isPointSearch) {
				moved = this.#transform([side.name, legacyModuloName(side)], value, type, (call) => call.function!.deterministic !== false);
			}
			if (!moved) return undefined;
			found = { key: moved.key, type: moved.keyType, steps: [] };
			({ value, type } = moved);
			isWidened = true;
		}
		if (!onRight) {
			if (!Object.hasOwn(mirrored, name)) return undefined;
			name = mirrored[name]!;
		}
		const cast = this.#matchTypes(node, found, value, type);
		if (!cast) return undefined;
		if (isWidened || cast.isWidened) {
			name = widened[name] ?? name;
			this.relaxed = true;
		}
		const range = (negated ? negations : comparisons)[name]!(cast.value, cast.type);
		return range && { kind: "range", key: found.key, negated, steps: cast.steps, range, type: cast.type, argument: found.argument };
	}

	/** Gives the constant and the column the same type if their values cannot be compared as they are. */
	#matchTypes(node: FilterNode, found: KeyColumn, value: Value, type: DataType) {
		const keyType = removeLowCardinality(found.type);
		const plain = removeNullable(keyType);
		const same = { value, type, steps: found.steps, isWidened: false };
		const isPlainNumber = (other: DataType): boolean => isNativeInteger(other) || isDateTime(other);
		if ((isPlainNumber(plain) && isPlainNumber(type)) || plain.equals(type)) return same;
		if (typeof value === "string" && isStringOrFixedString(removeLowCardinality(type))) {
			const converted = convertValue(value, types.string, plain);
			return converted === null ? undefined : { ...same, value: converted, type: plain };
		}
		const common = tryLeastSupertype([plain, type]);
		if (!common) return undefined;
		let isWidened = false;
		if (!type.equals(common)) {
			let converted: Value;
			try {
				converted = convertValue(value, type, common, true);
			} catch {
				converted = null;
			}
			if (converted === null) {
				const message = "Key expression contains comparison between inconvertible types";
				throw new DbError("BAD_TYPE_OF_FIELD", `${message}: ${common.name} and ${type.name} inside ${node.name}`);
			}
			value = converted;
			isWidened = !plain.equals(common);
		}
		if (plain.equals(common)) return { value, type: common, steps: found.steps, isWidened };
		const target = isNullable(keyType) ? makeNullableSafe(common) : common;
		const step = FunctionStep.cast(keyType, target, this.#context);
		if (!this.singlePoint && !step.hasMonotonicity) return undefined;
		return { value, type: common, steps: [...found.steps, step], isWidened };
	}
}

interface Chain {
	/** Type of the expression that the calls start with. */
	readonly start: DataType;
	/** Innermost first, with the number of the argument that is not constant. */
	readonly calls: readonly { readonly node: ActionNode; readonly argument: number }[];
}

const isAlwaysMonotonic = (node: ActionNode): boolean =>
	node.function!.monotonicity?.(node.type, null, null, node.children)?.always === true;

/** The calls that lead from the column `name` to a node, if they all have one argument that is not constant. */
function chainTo(node: ActionNode, name: string, isUsable: (node: ActionNode) => boolean): Chain | undefined {
	const calls: { node: ActionNode; argument: number }[] = [];
	let current = node;
	while (current.name !== name) {
		if (current.kind === "alias") {
			current = current.children[0]!;
			continue;
		}
		if (current.kind !== "function" || current.children.length > 2 || !isUsable(current)) return undefined;
		const changing = current.children.flatMap((child, i) => (child.constant ? [] : [i]));
		if (changing.length !== 1) return undefined;
		calls.unshift({ node: current, argument: changing[0]! });
		current = current.children[changing[0]!]!;
	}
	return { start: current.type, calls };
}
