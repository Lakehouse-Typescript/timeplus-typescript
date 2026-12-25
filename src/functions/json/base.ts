import { ColumnConst, type ColumnNullable } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { changeFormatSettings, type FormatSettings, formatSettingsFrom } from "../../serialization/index.ts";
import { type DataType, isNullable, makeNullable, NullableType, types } from "../../types/index.ts";
import { type Argument, type ArgumentInfo, type FunctionContext, plainColumn, plainType } from "../function.ts";

const formats = new WeakMap<object, FormatSettings>();

/** The way in which the query wants values to be written. */
export function formatSettingsOf({ settings }: FunctionContext): FormatSettings {
	let format = formats.get(settings);
	if (!format) {
		format = formatSettingsFrom(settings);
		formats.set(settings, format);
	}
	return format;
}

const extractFormats = new WeakMap<FormatSettings, FormatSettings>();

/** The same for functions that take values out of JSON. */
export function extractSettingsOf(context: FunctionContext): FormatSettings {
	const format = formatSettingsOf(context);
	let changed = extractFormats.get(format);
	if (!changed) {
		changed = changeFormatSettings(format, { nullAsDefault: false, json: { escapeSlashes: false } });
		extractFormats.set(format, changed);
	}
	return changed;
}

const isNullOnly = (type: DataType): boolean => isNullable(type) && type.onlyNull;

/** The type of a result that is null where an argument is. */
export function typeWithNulls(args: readonly ArgumentInfo[], type: DataType): DataType {
	if (args.some((arg) => arg.type.id === "nothing")) return types.nothing;
	if (args.some((arg) => isNullOnly(arg.type))) return new NullableType(types.nothing);
	return args.some((arg) => isNullable(plainType(arg.type))) ? makeNullable(type) : type;
}

export const hasNoValue = (type: DataType): boolean => type.id === "nothing" || isNullOnly(type);

/** The type that remains without `low_cardinality` and `nullable`. */
export function valueType(type: DataType): DataType {
	const plain = plainType(type);
	return isNullable(plain) ? plain.nested : plain;
}

/** The arguments without `low_cardinality` and `nullable`, and the places of the nulls if there may be any. */
export function valuesOf(args: readonly Argument[], rows: number): { values: Argument[]; nulls: Uint8Array | undefined } {
	let nulls: Uint8Array | undefined;
	const values = args.map((arg): Argument => {
		const type = plainType(arg.type);
		const column = plainColumn(arg.column, arg.type);
		if (!isNullable(type)) return { name: arg.name, type, column };
		nulls ??= new Uint8Array(rows);
		const isConst = column instanceof ColumnConst;
		const source = (isConst ? column.data : column) as ColumnNullable;
		if (isConst) {
			if (source.isNullAt(0)) nulls.fill(1);
		} else {
			for (let row = 0; row < rows; row++) nulls[row]! |= source.nulls[row]!;
		}
		return { name: arg.name, type: type.nested, column: isConst ? new ColumnConst(source.nested, rows) : source.nested };
	});
	return { values, nulls };
}

export function wrongCount(name: string, problem: string): DbError {
	return new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function ${name} ${problem}`);
}
