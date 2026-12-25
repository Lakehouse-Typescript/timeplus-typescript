import type { Column, ColumnVector, Value } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { addInterval } from "../../functions/dates/add-interval.ts";
import { Deltas } from "../../functions/dates/deltas.ts";
import { typeZone } from "../../functions/dates/moments.ts";
import { convertValueOrThrow } from "../../interpreter/convert-value.ts";
import { type DataType, type DateTime64Type, DecimalType, type FloatType, type IntervalUnit, isInteger, types } from "../../types/index.ts";
import type { SortColumn } from "../descriptions.ts";

/** A value of a column with `WITH FILL`: a big integer if the type has 64 bits or more, else a number. Undefined stands for null. */
export type FillValue = number | bigint | undefined;

/** Gives the value `count` steps behind `value`. */
type Step = (value: number | bigint, count: number) => number | bigint;

function invalid(message: string): never {
	throw new DbError("INVALID_WITH_FILL_EXPRESSION", message);
}

/** True if `a` comes before `b`. Null comes neither before nor behind anything. */
export function isLess(a: FillValue, b: FillValue, direction: 1 | -1): boolean {
	if (a === undefined || b === undefined) return false;
	return direction > 0 ? a < b : b < a;
}

/** The place of a type in the list of kinds of values in Proton, by which it decides what is wide enough. */
function rankOf(type: DataType): number {
	const { id } = type;
	if (isInteger(type)) {
		if (type.bits <= 64) return type.signed ? 2 : 1;
		return type.bits === 128 ? (type.signed ? 5 : 4) : type.signed ? 25 : 24;
	}
	const ranks: Partial<Record<typeof id, number>> = {
		date: 1,
		datetime: 1,
		date32: 2,
		interval: 2,
		enum8: 2,
		enum16: 2,
		float32: 3,
		float64: 3,
		decimal32: 19,
		decimal64: 20,
		datetime64: 20,
		decimal128: 21,
		decimal256: 23,
		uuid: 27,
		bool: 28,
		ipv4: 30,
		ipv6: 31,
	};
	return ranks[id] ?? Number.POSITIVE_INFINITY;
}

/** Decimals with the same ticks. */
const decimalOf = ({ scale }: DateTime64Type): DataType => new DecimalType(18, scale);

/** What the values of `WITH FILL` are converted to for a column, and the largest kind of values that are taken. */
function targetOf(type: DataType): { readonly target: DataType; readonly rank: number } | undefined {
	if (isInteger(type) && type.bits > 64) return { target: type, rank: type.bits === 128 ? 5 : 25 };
	if (isInteger(type) || type.id === "bool" || type.id === "date" || type.id === "date32" || type.id === "datetime") {
		return { target: types.int64, rank: 2 };
	}
	if (type.id === "datetime64") return { target: decimalOf(type as DateTime64Type), rank: 20 };
	return type.id === "float32" || type.id === "float64" ? { target: types.float64, rank: 3 } : undefined;
}

const isTime = ({ id }: DataType): boolean => id === "date" || id === "date32" || id === "datetime" || id === "datetime64";

/** Lengths of units in seconds, on average. */
const averageSeconds: Readonly<Record<IntervalUnit, number>> = {
	nanosecond: 0,
	microsecond: 0,
	millisecond: 0,
	second: 1,
	minute: 60,
	hour: 3600,
	day: 86400,
	week: 604800,
	month: 2629746,
	quarter: 7889238,
	year: 31556952,
};

function intervalStep(by: bigint, unit: IntervalUnit, type: DataType): Step {
	if (type.id === "date" || type.id === "date32") {
		const seconds = Math.abs(Number(by) * averageSeconds[unit]);
		if (seconds < 86400) invalid(`Value of step is to low (${seconds} seconds). Must be >= 1 day`);
	} else if (!isTime(type)) {
		invalid(`STEP of Interval type can be used only with Date/DateTime types, but got ${type.name}`);
	}
	const isWide = type.id === "datetime64";
	const count = isWide ? by / 10n ** BigInt((type as DateTime64Type).scale) : by;
	const zone = typeZone(type);
	const words = new BigInt64Array(1);
	const deltas = new Deltas(new Int32Array(words.buffer), true);
	const column = type.columnOf([isWide ? 0n : 0]) as ColumnVector;
	return (value, times) => {
		words[0] = isWide ? count * BigInt(times) : BigInt(Math.imul(Number(BigInt.asIntN(32, count)), times));
		column.data[0] = value;
		const { data } = addInterval({ name: "", type, column }, deltas, unit, zone) as ColumnVector;
		return isWide ? data[0]! : Number(data[0]!);
	};
}

function numberStep(by: number | bigint): Step {
	return typeof by === "bigint"
		? (value, count) => (value as bigint) + by * BigInt(count)
		: (value, count) => (value as number) + by * count;
}

/** One column with `WITH FILL`. */
export class FillColumn {
	readonly direction: 1 | -1;
	readonly from: FillValue;
	readonly to: FillValue;
	readonly step: Step;
	readonly #staleStep: Step | undefined;
	/** Proton cannot add intervals to the values of `FROM` and `TO`, as it keeps them as signed numbers and expects unsigned ones. */
	readonly needsOwnValues: boolean;
	/** Values that would fall below 0 become very large ones, except for those that come from `FROM` or `TO`. */
	readonly wraps: boolean;
	readonly #isBig: boolean;

	/** `type` is that of the column. */
	constructor(type: DataType, { direction, fill }: SortColumn) {
		const { from, fromType, to, toType, step, stepType, stepUnit, staleness, stalenessType, stalenessUnit } = fill!;
		const wrong = (): never => invalid(`Incompatible types of WITH FILL expression values with column type ${type.name}`);
		for (const given of [fromType, toType]) if (given && isTime(given) && !given.equals(type)) wrong();
		const { target, rank } = targetOf(type) ?? wrong();
		const { kind } = type as FloatType;
		const isBig = !(kind === "f32" || kind === "f64" || /^[ui](8|16|32)$/.test(kind));
		const given = [
			[from, fromType],
			[to, toType],
			[step, stepType],
			[staleness, stalenessType],
		] as const;
		if (given.some(([value, own]) => value !== undefined && value !== null && rankOf(own ?? typeOf(value)) > rank)) wrong();
		const [first, last, by, stale] = given.map(([value, own]): FillValue => {
			if (value === undefined || value === null) return undefined;
			const source = own ?? typeOf(value);
			const plain = source.id === "datetime64" ? decimalOf(source as DateTime64Type) : source;
			const converted = convertValueOrThrow(value, plain, target) as number | bigint;
			return isBig ? BigInt(converted) : Number(converted);
		});
		const stepOf = (size: number | bigint, unit: IntervalUnit | undefined): Step =>
			unit ? intervalStep(BigInt(size), unit, type) : numberStep(size);
		this.direction = direction;
		this.from = first;
		this.to = last;
		this.step = stepOf(by!, stepUnit);
		this.needsOwnValues = stepUnit !== undefined && (type.id === "date" || type.id === "datetime");
		const isUnsigned = isInteger(type) ? !type.signed : type.id === "bool" || type.id === "date" || type.id === "datetime";
		this.wraps = isUnsigned && stepUnit === undefined;
		this.#staleStep = stale === undefined ? undefined : stepOf(stale, stalenessUnit);
		this.#isBig = isBig;
		if (isInteger(type) && !type.signed && ((first ?? 0) < 0 || (last ?? 0) < 0)) {
			invalid(`WITH FILL bound values cannot be negative for unsigned type ${type.name}`);
		}
	}

	get hasStaleness(): boolean {
		return this.#staleStep !== undefined;
	}

	/** Up to where rows can follow one with this value, by the `STALENESS`. */
	staleAt(value: number | bigint): number | bigint {
		const bound = this.#staleStep!(value, 1);
		if (bound >= 0 || !this.wraps) return bound;
		return typeof bound === "bigint" ? BigInt.asUintN(64, bound) : bound + 2 ** 64;
	}

	read(column: Column, row: number): FillValue {
		if (column.isNullAt(row)) return undefined;
		const value = column.get(row) as number | bigint | boolean;
		return this.#isBig ? (value as bigint) : Number(value);
	}
}

/** The type of a plain number. */
function typeOf(value: Value): DataType {
	if (typeof value === "number" && !Number.isInteger(value)) return types.float64;
	return (value as number | bigint) < 0 ? types.int64 : types.uint64;
}
