import { ColumnConst, ColumnString } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	type DataType,
	DateTime64Type,
	DateTimeType,
	getServerTimeZone,
	isDateTime,
	isDateTime64,
	isNullable,
	types,
} from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { resultZone } from "./moments.ts";

const constantText = (text: string, rows: number) => new ColumnConst(ColumnString.of([text]), rows);

/** The time zone of the server. */
const timeZone: FunctionDefinition = {
	name: "timezone",
	arity: 0,
	deterministic: false,
	returnType: () => types.string,
	execute: (_args, _type, rows) => constantText(getServerTimeZone(), rows),
};

/** Name of the time zone of a type, `nullable` or not; undefined if it has none. */
function zoneOfType(type: DataType): string | undefined {
	const plain = isNullable(type) ? type.nested : type;
	return isDateTime(plain) || isDateTime64(plain) ? plain.timeZone : undefined;
}

const timeZoneOf: FunctionDefinition = {
	name: "timezone_of",
	arity: 1,
	ownNulls: true,
	ownLowCardinality: true,
	returnType([arg]) {
		if (zoneOfType(arg!.type) !== undefined) return types.string;
		throw new DbError("BAD_ARGUMENTS", "Bad argument for function timezone_of, should be datetime or datetime64");
	},
	execute: ([arg], _type, rows) => constantText(zoneOfType(arg!.type)!, rows),
	constantResult: ([arg]) => constantText(zoneOfType(arg!.type)!, 1),
};

/** Changes only the type, and so what the time looks like as text. */
const toTimeZone: FunctionDefinition = {
	name: "to_timezone",
	arity: 2,
	ownConstants: true,
	returnType(args) {
		const { type } = args[0]!;
		if (!isDateTime(type) && !isDateTime64(type)) {
			const message = `Illegal type ${type.name} of argument of function to_timezone. Should be dateTime or datetime64`;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
		}
		const zone = resultZone(args, 1);
		return isDateTime(type) ? new DateTimeType(zone) : new DateTime64Type(type.scale, zone);
	},
	execute: ([time]) => time!.column,
	monotonicity: () => ({ increasing: true, always: true }),
};

register(timeZone, timeZoneOf, toTimeZone);
