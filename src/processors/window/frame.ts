import { DbError } from "../../common/errors.ts";
import { valueKindName, valueToText } from "../../interpreter/convert-value.ts";
import { type DataType, isDecimal, isFloat, isInteger } from "../../types/index.ts";
import type { FrameOffset, WindowDescription, WindowFrame } from "../descriptions.ts";

const MOST_ROWS = 2 ** 31 - 1;

const textOf = ({ value, type }: FrameOffset): string => (typeof value === "string" ? value : valueToText(value, type).replaceAll("'", ""));

/** The number at the start of a text, 0 if there is none. */
const numberIn = (text: string): number => Number.parseFloat(text) || 0;

const isNumber = (type: DataType): boolean =>
	isInteger(type) || isFloat(type) || type.id === "bool" || type.id === "date" || type.id === "datetime";

/** Whether an offset is not greater than another one. Numbers of all types can be compared, also with ones that are written as text. */
function isLessOrEqual(a: FrameOffset, b: FrameOffset): boolean {
	if (a.value === null || b.value === null) return true;
	let [left, right] = [a.value, b.value];
	if (typeof left === "string" && isNumber(b.type)) left = numberIn(left);
	else if (typeof right === "string" && isNumber(a.type)) right = numberIn(right);
	else if (isDecimal(a.type) || isDecimal(b.type)) {
		const scaleOf = ({ type }: FrameOffset): number => (isDecimal(type) ? type.scale : 0);
		left = Number(left) / 10 ** scaleOf(a);
		right = Number(right) / 10 ** scaleOf(b);
	} else if (typeof left !== typeof right && !(isNumber(a.type) && isNumber(b.type))) {
		throw new DbError("BAD_TYPE_OF_FIELD", `Cannot compare ${valueKindName(left, a.type)} with ${valueKindName(right, b.type)}`);
	}
	return left <= right;
}

function checkRows({ value, type }: FrameOffset, which: "start" | "end", frame: WindowFrame): void {
	const isWhole = isInteger(type) || type.id === "bool";
	if (isWhole && (value as number | bigint) >= 0 && (value as number | bigint) < MOST_ROWS) return;
	const name = frame.type.toUpperCase();
	throw new DbError(
		"BAD_ARGUMENTS",
		`Frame ${which} offset for '${name}' frame must be a nonnegative 32-bit integer, '${valueToText(value, type)}' of type '${valueKindName(value, type)}' given`,
	);
}

function boundText(offset: FrameOffset, isPreceding: boolean): string {
	return `${textOf(offset)} ${isPreceding ? "PRECEDING" : "FOLLOWING"}`;
}

function frameText({ type, begin, beginOffset, beginPreceding, end, endOffset, endPreceding }: WindowFrame): string {
	const text = (bound: string, offset: FrameOffset | undefined, isPreceding: boolean): string =>
		offset ? boundText(offset, isPreceding) : bound === "current" ? "CURRENT ROW" : `UNBOUNDED ${isPreceding ? "PRECEDING" : "FOLLOWING"}`;
	return `${type.toUpperCase()} BETWEEN ${text(begin, beginOffset, beginPreceding)} AND ${text(end, endOffset, endPreceding)}`;
}

/** Throws if the frame of a window ends before it starts, or if its offsets are not ones that rows or ranges can have. */
export function checkWindow({ frame, orderBy }: WindowDescription): void {
	const { type, begin, beginOffset, beginPreceding, end, endOffset, endPreceding } = frame;
	if (type !== "range") {
		if (beginOffset) checkRows(beginOffset, "start", frame);
		if (endOffset) checkRows(endOffset, "end", frame);
	}
	if (beginOffset && endOffset) {
		const isInOrder =
			beginPreceding === endPreceding
				? beginPreceding
					? isLessOrEqual(endOffset, beginOffset)
					: isLessOrEqual(beginOffset, endOffset)
				: beginPreceding;
		if (!isInOrder) {
			const [from, to] = [boundText(beginOffset, beginPreceding), boundText(endOffset, endPreceding)];
			throw new DbError("BAD_ARGUMENTS", `Frame start offset ${from} does not precede the frame end offset ${to}`);
		}
	} else if ((begin === "current" && endOffset && endPreceding) || (end === "current" && beginOffset && !beginPreceding)) {
		throw new DbError("BAD_ARGUMENTS", `Window frame '${frameText(frame)}' is invalid`);
	}
	if (type === "range" && (beginOffset || endOffset) && orderBy.length !== 1) {
		throw new DbError("BAD_ARGUMENTS", `The RANGE OFFSET window frame requires exactly one ORDER BY column, ${orderBy.length} given`);
	}
}
