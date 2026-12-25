import { type Column, ColumnConst, ColumnLowCardinality, ColumnNullable } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	type DataType,
	DateTime64Type,
	DateTimeType,
	type DecimalId,
	DecimalType,
	isLowCardinality,
	isNullable,
	makeNullable,
	maxDecimalPrecision,
	NullableType,
	parseType,
	removeNullable,
	types,
} from "../../types/index.ts";
import { type ArgumentDescription, checkArguments } from "../arguments.ts";
import {
	type Argument,
	type ArgumentInfo,
	constantValue,
	type FunctionContext,
	type FunctionDefinition,
	plainColumn,
} from "../function.ts";
import { Converter } from "./convert.ts";
import { register } from "./define.ts";
import { selectRows } from "./select.ts";

/** `accurate_cast_or_default` and `to_<type>_or_default`: exact conversions with a default value for what cannot be converted. */

function resultOf(to: DataType, args: readonly ArgumentInfo[], other: ArgumentInfo | undefined, context: FunctionContext): DataType {
	const isKept = context.settings.bool("cast_keep_nullable") && isNullable(args[0]!.type);
	const type = isKept ? makeNullable(to) : to;
	if (other && !other.type.equals(type)) {
		throw new DbError("BAD_ARGUMENTS", `Default value type should be same as cast type. Expected ${type.name}. Actual ${other.type.name}`);
	}
	return type;
}

function convert({ type, column }: Argument, to: DataType, rows: number, context: FunctionContext, other?: Argument): Column {
	if (isLowCardinality(to)) {
		const plain = other && { ...other, type: to.nested, column: plainColumn(other.column, to) };
		return ColumnLowCardinality.encode(convert({ name: "", type, column }, to.nested, rows, context, plain).full());
	}
	const nullable = new NullableType(removeNullable(to));
	const converter = new Converter("accurate_or_null", context, "__cast");
	const converted = converter.plan(type, nullable)(column.full(), rows) as ColumnNullable;
	const { nested, nulls } = converted;
	if (!nulls.includes(1)) return isNullable(to) ? converted : nested;
	const values = isNullable(to) ? new ColumnNullable(nested, new Uint8Array(rows)) : nested;
	return selectRows(nulls, [values, other ? other.column : new ColumnConst(to.defaults(1), rows)], rows);
}

const integer = /^u?int(8|16|32|64)$/;

function decimalOf(id: DecimalId, scale: number): DecimalType {
	if (scale > maxDecimalPrecision[id]) throw new DbError("ARGUMENT_OUT_OF_BOUND", `Scale ${scale} is out of bounds`);
	return DecimalType.widest(id, scale);
}

/** `make` makes the type out of the scale and the time zone that stand in front of the default. */
function toTypeOrDefault(id: string, needsScale: boolean, takesZone: boolean, make: (scale: number, zone: string) => DataType) {
	const name = `to_${id}_or_default`;
	const needed: ArgumentDescription[] = [{ name: "Value" }];
	if (needsScale) needed.push({ name: "scale", expected: "const Integer", accepts: (type) => integer.test(type.id), mustBeConstant: true });
	const zone = { name: "timezone", expected: "const String", accepts: (type: DataType) => type.id === "string", mustBeConstant: true };
	const optional: ArgumentDescription[] = [...(takesZone ? [zone] : []), { name: "default_value" }];
	const place = 1 + Number(needsScale) + Number(takesZone);
	return {
		name,
		ownNulls: true,
		cheap: true,
		returnType(args, context) {
			checkArguments(name, args, needed, optional);
			const scale = args[1];
			if (needsScale && !scale!.type.id.startsWith("uint")) {
				throw new DbError("BAD_ARGUMENTS", `Function ${name} decimal scale should have native UInt type. Actual ${scale!.type.name}`);
			}
			const zone = takesZone ? args[place - 1] : undefined;
			const to = make(needsScale ? Number(constantValue(scale)) : 0, zone ? (constantValue(zone) as string) : "");
			return resultOf(to, args, args[place], context);
		},
		execute: (args, to, rows, context) => convert(args[0]!, to, rows, context, args[place]),
	} satisfies FunctionDefinition;
}

const plainTargets = [
	...["uint8", "uint16", "uint32", "uint64", "uint256", "int8", "int16", "int32", "int64", "int128", "int256"],
	...["float32", "float64", "date", "date32", "uuid", "ipv4", "ipv6"],
] as const;
const decimalTargets: readonly DecimalId[] = ["decimal32", "decimal64", "decimal128", "decimal256"];

register(
	{
		name: "accurate_cast_or_default",
		ownNulls: true,
		cheap: true,
		constantArguments: [1],
		returnType(args, context) {
			const [, text, other] = args;
			if (args.length !== 2 && args.length !== 3) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Function accurate_cast_or_default expected 2 or 3 arguments. Actual ${args.length}`,
				);
			}
			if (text!.type.id !== "string" || !text!.constant) {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Second argument to accurate_cast_or_default must be a constant string describing type. Actual ${text!.type.name}`,
				);
			}
			return resultOf(parseType(constantValue(text) as string), args, other, context);
		},
		execute: (args, to, rows, context) => convert(args[0]!, to, rows, context, args[2]),
	},
	...plainTargets.map((id) => toTypeOrDefault(id, false, false, () => types[id])),
	...decimalTargets.map((id) => toTypeOrDefault(id, true, false, (scale) => decimalOf(id, scale))),
	toTypeOrDefault("datetime", false, true, (_, zone) => new DateTimeType(zone)),
	toTypeOrDefault("datetime64", true, true, (scale, zone) => new DateTime64Type(scale, zone)),
);
