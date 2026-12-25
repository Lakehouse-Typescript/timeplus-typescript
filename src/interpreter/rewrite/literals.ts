import { ByteWriter } from "../../common/bytes.ts";
import { sipHash128 } from "../../common/hash/sip.ts";
import type { Expression, LiteralValue } from "../../parser/index.ts";
import { literalTypeNumbers, writeLiteral } from "../../parser/literal-values.ts";
import { nameOf, treeKey } from "./walk.ts";

/** Order of constants and of expressions, as far as it can be seen in rewritten queries. */

/** Constants of different types are ordered by the type. */
export function compareLiterals(a: LiteralValue, b: LiteralValue): number {
	if (a.type !== b.type) return literalTypeNumbers[a.type] - literalTypeNumbers[b.type];
	if (a.type === "null") return 0;
	if (a.type === "map") return compareLists(a.value.map(entryOf), (b as typeof a).value.map(entryOf));
	if (a.type === "array" || a.type === "tuple") return compareLists(a.value, (b as typeof a).value);
	const other = (b as typeof a).value;
	return a.value < other ? -1 : a.value > other ? 1 : 0;
}

function entryOf([key, value]: [LiteralValue, LiteralValue]): LiteralValue {
	return { type: "tuple", value: [key, value] };
}

function compareLists(a: readonly LiteralValue[], b: readonly LiteralValue[]): number {
	for (let i = 0; i < a.length && i < b.length; i++) {
		const order = compareLiterals(a[i]!, b[i]!);
		if (order) return order;
	}
	return a.length - b.length;
}

/** The value of a whole number, or nothing for all else. */
export function wholeOf(node: Expression | undefined): bigint | undefined {
	return node?.kind === "literal" && (node.value.type === "uint64" || node.value.type === "int64") ? node.value.value : undefined;
}

function writeTree(out: ByteWriter, node: Expression): void {
	const lists: Expression[][] = [];
	if (node.kind === "literal") {
		out.text("Literal_");
		writeLiteral(out, node.value);
	} else if (node.kind === "identifier") out.text(`Identifier_${nameOf(node)}`);
	else if (node.kind === "function") {
		out.u64(BigInt(node.name.length));
		out.text(`${node.name}Function_${node.name}`);
		lists.push(node.args);
		if (node.parameters) lists.push(node.parameters);
	} else out.text(treeKey(node));
	out.u64(BigInt(lists.length));
	for (const list of lists) {
		out.text("ExpressionList");
		out.u64(BigInt(list.length));
		for (const child of list) writeTree(out, child);
	}
}

/**
 * A number that is equal for equal expressions. Proton orders expressions by it, for example the groups of a long `OR`.
 * It is the same as there for expressions made of names, constants and functions.
 */
export function treeHash(node: Expression): bigint {
	const out = new ByteWriter();
	writeTree(out, node);
	const hash = sipHash128(out.view());
	return (BigInt.asUintN(64, hash) << 64n) | (hash >> 64n);
}
