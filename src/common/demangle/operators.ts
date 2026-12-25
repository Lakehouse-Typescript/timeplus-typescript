/** The operators of C++ by their codes in names of symbols. */
import { precedence } from "./nodes.ts";

export type OperatorKind =
	| "binary"
	| "prefix"
	| "postfix"
	| "index"
	| "member"
	| "new"
	| "delete"
	| "call"
	| "cast"
	| "conditional"
	| "nameOnly"
	| "namedCast"
	| "ofType"
	| "ofValue";

export interface Operator {
	readonly kind: OperatorKind;
	readonly symbol: string;
	readonly precedence: number;
}

const groups: readonly [kind: OperatorKind, weight: number, operators: string][] = [
	// LLVM takes a division for an assignment.
	["binary", precedence.assign, "dv / aN &= aS = dV /= eO ^= lS <<= mI -= mL *= oR |= pL += rM %= rS >>="],
	["binary", precedence.multiplicative, "ml * rm %"],
	["binary", precedence.additive, "mi - pl +"],
	["binary", precedence.shift, "ls << rs >>"],
	["binary", precedence.spaceship, "ss <=>"],
	["binary", precedence.relational, "ge >= gt > le <= lt <"],
	["binary", precedence.equality, "eq == ne !="],
	["binary", precedence.and, "an &"],
	["binary", precedence.xor, "eo ^"],
	["binary", precedence.or, "or |"],
	["binary", precedence.andIf, "aa &&"],
	["binary", precedence.orIf, "oo ||"],
	["binary", precedence.comma, "cm ,"],
	["prefix", precedence.unary, "ad & co ~ de * ng - nt ! ps +"],
	["postfix", precedence.postfix, "mm -- pp ++"],
	["index", precedence.postfix, "ix []"],
	["member", precedence.memberPointer, "ds .* pm ->*"],
	["member", precedence.postfix, "dt . pt ->"],
	["new", precedence.unary, "na new[] nw new"],
	["delete", precedence.unary, "da delete[] dl delete"],
	["call", precedence.postfix, "cl ()"],
	["cast", precedence.cast, "cv cast"],
	["conditional", precedence.conditional, "qu ?"],
	["nameOnly", precedence.primary, "aw co_await"],
	["namedCast", precedence.postfix, "cc const_cast dc dynamic_cast rc reinterpret_cast sc static_cast"],
	["ofType", precedence.unary, "at alignof st sizeof"],
	["ofValue", precedence.unary, "az alignof sz sizeof"],
	["ofType", precedence.postfix, "ti typeid"],
	["ofValue", precedence.postfix, "te typeid"],
];

export const operators: ReadonlyMap<string, Operator> = new Map(
	groups.flatMap(([kind, weight, text]) =>
		[...text.matchAll(/(\S+) (\S+)/g)].map(([, code, symbol]): [string, Operator] => [
			code!,
			{ kind, symbol: symbol!, precedence: weight },
		]),
	),
);

/** The name of the function of an operator, if there can be such a function. */
export function operatorName({ kind, symbol }: Operator): string | undefined {
	if (kind === "namedCast" || kind === "ofType" || kind === "ofValue" || (kind === "member" && symbol !== "->")) return undefined;
	return `operator${/^[a-z]/.test(symbol) ? " " : ""}${symbol}`;
}
