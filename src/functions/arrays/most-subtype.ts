import { DbError } from "../../common/errors.ts";
import {
	ArrayType,
	type DataType,
	isArray,
	isDateTime,
	isDateTime64,
	isNullable,
	NullableType,
	removeNullable,
	TupleType,
	types,
} from "../../types/index.ts";

export interface MostSubtypeOptions {
	/** Whether to throw if no value has all types, instead of giving the type nothing. */
	readonly needsResult: boolean;
	/** Whether the result is nullable if one of the types is, and not only if all of them are. */
	readonly keepsNulls?: boolean;
}

const integers = /^(u?)int(8|16|32|64)$/;

const isDay = (type: DataType): boolean => type.id === "date" || isDateTime(type) || isDateTime64(type);

/** The largest type whose values all types have, more or less: the smallest one of numbers, and dates for times. */
export function getMostSubtype(list: readonly DataType[], options: MostSubtypeOptions): DataType {
	const none = (reason = ""): DataType => {
		if (!options.needsResult) return types.nothing;
		throw new DbError(
			"NO_COMMON_TYPE",
			`Data types ${list.map((type) => type.name).join(", ")} are incompatible, and a function or an expression cannot return those incompatible data types.${reason && ` because some of them are ${reason}`}`,
		);
	};
	const first = list[0]!;
	if (list.length === 1 && first.id === "nothing" && options.needsResult) {
		throw new DbError("NO_COMMON_TYPE", "There is no common type for type nothing");
	}
	if (list.every((type) => type.equals(first))) return first;
	if (list.some((type) => type.id === "nothing")) return none("nothing");

	const arrays = list.filter(isArray);
	if (arrays.length > 0) {
		if (arrays.length < list.length) return none("array and some of them are not");
		return new ArrayType(
			getMostSubtype(
				arrays.map((type) => type.nested),
				{ ...options, needsResult: false },
			),
		);
	}

	const tuples = list.filter((type) => type instanceof TupleType);
	if (tuples.length > 0) {
		if (tuples.length < list.length) return none("tuple and some of them are not");
		const size = tuples[0]!.elements.length;
		if (tuples.some((type) => type.elements.length !== size)) {
			if (!options.needsResult) return types.nothing;
			const names = list.map((type) => type.name).join(", ");
			throw new DbError(
				"NO_COMMON_TYPE",
				`Data types ${names} are incompatible, and a function or an expression cannot return those incompatible data types. because tuples have different sizes`,
			);
		}
		return new TupleType(
			tuples[0]!.elements.map((_, i) =>
				getMostSubtype(
					tuples.map((type) => type.elements[i]!),
					options,
				),
			),
		);
	}

	const nullable = list.filter(isNullable);
	if (nullable.length > 0) {
		const nested = list.map(removeNullable);
		if (nullable.length < list.length && !options.keepsNulls) return getMostSubtype(nested, options);
		return new NullableType(getMostSubtype(nested, { ...options, needsResult: false }));
	}

	const texts = list.filter((type) => type.id === "string" || type.id === "fixed_string");
	if (texts.length > 0) {
		const fixed = texts.filter((type) => type.id === "fixed_string");
		if (fixed.some((type) => !type.equals(fixed[0]!))) return none("fixed_strings with different length");
		if (texts.length < list.length) return none("string/fixed_string and some of them are not");
		return fixed[0] ?? types.string;
	}

	const days = list.filter(isDay);
	if (days.length > 0) return days.length < list.length ? none("date/datetime and some of them are not") : types.date;

	const numbers = list.filter((type) => numberId(type) !== undefined);
	if (numbers.length === 0) return none();
	if (numbers.length < list.length) return none("numbers and some of them are not");
	const ids = numbers.map((type) => numberId(type)!);
	const smallest = (sign: string): number =>
		Math.min(...ids.map((id) => integers.exec(id)).map((match) => (match?.[1] === sign ? Number(match[2]) : Number.POSITIVE_INFINITY)));
	const signed = smallest("");
	const unsigned = smallest("u");
	if (signed === Number.POSITIVE_INFINITY && unsigned === signed) return ids.includes("float32") ? types.float32 : types.float64;
	return types[(unsigned <= signed ? `uint${unsigned}` : `int${signed}`) as "uint8"];
}

/** Numbers that Proton knows how to compare here. */
function numberId({ id }: DataType): string | undefined {
	if (id === "bool") return "uint8";
	return integers.test(id) || id === "float32" || id === "float64" ? id : undefined;
}
