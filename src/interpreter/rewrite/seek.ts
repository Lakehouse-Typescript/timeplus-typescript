import { stringToBytes } from "../../common/bstr.ts";
import { ByteReader } from "../../common/bytes.ts";
import { tryParseDateTime64BestEffort } from "../../common/date-best-effort.ts";
import { DbError } from "../../common/errors.ts";
import { TimeZone } from "../../common/time-zone.ts";
import { columnName, type Expression, formatNode, type SelectQuery } from "../../parser/index.ts";
import type { TableColumns } from "../tables.ts";
import type { Constant, RewriteContext } from "./context.ts";
import { tableOfIdentifier } from "./names.ts";
import { eventTimeColumn, literalOf, rewrite, sequenceColumn } from "./walk.ts";

/** Where to start reading a stream, by the conditions on `_tp_time` and `_tp_sn` in `WHERE`. */

export interface SeekPoint {
	/** The expression as text, or `earliest`. */
	readonly text: string;
	readonly by: "time" | "sequence";
	/** Milliseconds since 1970, or a sequence number; -2 for the earliest. */
	readonly point: bigint;
}

const earliest: SeekPoint = { text: "earliest", by: "sequence", point: -2n };
const firstSequenceNumber = 1n;

const comparisons = new Set(["equals", "greater", "greater_or_equals", "less", "less_or_equals", "not_equals"]);

/** Looks for conditions such as `_tp_time > '2023-01-01'` in `WHERE`. One result for each table. Conditions that say nothing become `true`. */
export function collectSeekPoints(
	select: SelectQuery,
	tables: readonly TableColumns[],
	context: RewriteContext,
): (SeekPoint | undefined)[] {
	const found: SeekPoint[][] = tables.map(() => []);

	function change(node: Expression): Expression {
		if (node.kind !== "function" || !comparisons.has(node.name)) return node;
		const [left, right] = node.args as [Expression, Expression];
		const leftBy = seekColumn(left);
		const rightBy = seekColumn(right);
		if (!leftBy && !rightBy) return node;
		if (leftBy && rightBy) {
			throw new DbError(
				"UNEXPECTED_EXPRESSION",
				`Invalid event predicate. Comparison between ${formatNode(left)} and ${formatNode(right)} is not supported`,
			);
		}
		const by = (leftBy ?? rightBy)!;
		const [column, bound] = leftBy ? [left, right] : [right, left];
		const table = column.kind === "identifier" ? tableOfIdentifier(column, tables) : undefined;
		if (table === undefined) throw new DbError("UNEXPECTED_EXPRESSION", `Unknown column identifier '${formatNode(column)}'`);
		const point = evaluatePoint(by, bound, context);

		// Which way the comparison goes if the column stands on the left.
		const fromBelow = leftBy ? ["greater", "greater_or_equals"] : ["less", "less_or_equals"];
		if (by === "time" && bound.kind === "function" && bound.name === "earliest_timestamp") {
			if (!fromBelow.includes(node.name)) {
				throw new DbError("UNEXPECTED_EXPRESSION", `Invalid event time predicate '${formatNode(node)}'`);
			}
			found[table]!.push(earliest);
			return literalOf(true);
		}
		const isBounded = node.name === "equals" || fromBelow.includes(node.name);
		found[table]!.push(isBounded ? { text: columnName(bound), by, point } : earliest);
		return node;
	}

	if (select.where) select.where = rewrite(select.where, change);
	return found.map(firstPoint);
}

function seekColumn(node: Expression): SeekPoint["by"] | undefined {
	if (node.kind !== "identifier" || node.isTable) return undefined;
	const name = node.parts.at(-1);
	return name === eventTimeColumn ? "time" : name === sequenceColumn ? "sequence" : undefined;
}

function evaluatePoint(by: SeekPoint["by"], node: Expression, context: RewriteContext): bigint {
	try {
		// The streaming functions are not constant.
		rewrite(node, (child) => {
			if (child.kind === "function") child.name = { __streaming_now: "now", __streaming_now64: "now64" }[child.name] ?? child.name;
			return child;
		});
		const constant = context.evaluate(node);
		return by === "time" ? timePoint(constant) : sequencePoint(constant);
	} catch {
		const text = formatNode(node);
		throw new DbError(
			"UNEXPECTED_EXPRESSION",
			by === "time"
				? `The event time predicate expression must be constant timestamp string or expression. But got '${text}'`
				: `The event sequence number predicate expression must be constant sequence number expression greater than or equal to ${firstSequenceNumber}. But got '${text}'`,
		);
	}
}

function timePoint({ value, type }: Constant): bigint {
	switch (type.id) {
		case "string": {
			const point = parseTimePoint(value as string);
			if (point !== undefined) return point;
			break;
		}
		case "date":
		case "date32":
			return BigInt(value as number) * 86_400_000n;
		case "datetime":
			return BigInt(value as number) * 1000n;
		case "datetime64":
			// Proton does not look at the scale.
			return value as bigint;
	}
	throw new DbError("UNEXPECTED_EXPRESSION", "The event time predicate requrie a constant timestamp string or expression");
}

/** Milliseconds of a date and time in any common form. Undefined if the text is something else. */
export function parseTimePoint(text: string): bigint | undefined {
	if (!text.includes("-")) return undefined;
	return tryParseDateTime64BestEffort(new ByteReader(stringToBytes(text)), 3, TimeZone.get("UTC"));
}

function sequencePoint({ value, type }: Constant): bigint {
	if (!/^u?int(8|16|32|64)$/.test(type.id)) throw new DbError("UNEXPECTED_EXPRESSION", "not a number");
	const point = BigInt(value as number | bigint);
	return point > firstSequenceNumber ? point : firstSequenceNumber;
}

/** Sequence numbers win over times, times over `earliest`; and of two points of the same kind the first one. */
function firstPoint(points: readonly SeekPoint[]): SeekPoint | undefined {
	return points.reduce<SeekPoint | undefined>((best, next) => {
		if (!best) return next;
		if (best.by === next.by) return BigInt.asUintN(64, next.point) < BigInt.asUintN(64, best.point) ? next : best;
		return next.by === "sequence" || best.text === "earliest" ? next : best;
	}, undefined);
}
