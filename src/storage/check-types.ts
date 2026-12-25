import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import {
	type DataType,
	FixedStringType,
	isArray,
	isJson,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	isVariant,
	removeNullable,
	tryLeastSupertype,
} from "../types/index.ts";

const LONGEST_FIXED_STRING = 256;

const illegal = (type: DataType, why: string): DbError =>
	new DbError("ILLEGAL_COLUMN", `Cannot create column with type '${type.name}' because ${why}`);

const notAllowed = (type: DataType, what: string, setting: string): DbError =>
	illegal(type, `experimental ${what} type is not allowed. Set setting ${setting} = 1 in order to allow it`);

/** The types right inside of a type. */
function parts(type: DataType): readonly DataType[] {
	if (isArray(type) || isNullable(type) || isLowCardinality(type)) return [type.nested];
	if (isTuple(type)) return type.elements;
	if (isMap(type)) return [type.key, type.value];
	if (isVariant(type)) return type.variants;
	if (isJson(type)) return [...type.typedPaths.values()];
	return [];
}

/** Throws if the settings say that new columns must not have the type, or a type inside of it. */
export function checkColumnType(type: DataType, settings: Settings): void {
	if (isLowCardinality(type) && !settings.bool("allow_suspicious_low_cardinality_types")) {
		const inner = removeNullable(type.nested);
		if (inner.id !== "string" && inner.id !== "fixed_string") {
			throw new DbError(
				"SUSPICIOUS_TYPE_FOR_LOW_CARDINALITY",
				`Creating columns of type ${type.name} is prohibited by default due to expected negative impact on performance. It can be enabled with the "allow_suspicious_low_cardinality_types" setting.`,
			);
		}
	}
	if (type instanceof FixedStringType && type.width > LONGEST_FIXED_STRING && !settings.bool("allow_suspicious_fixed_string_types")) {
		const why = `fixed string with size > ${LONGEST_FIXED_STRING} is suspicious`;
		throw illegal(type, `${why}. Set setting allow_suspicious_fixed_string_types = 1 in order to allow it`);
	}
	if (isVariant(type)) {
		if (!settings.bool("allow_experimental_variant_type")) throw notAllowed(type, "Variant", "allow_experimental_variant_type");
		if (!settings.bool("allow_suspicious_variant_types")) checkVariants(type, type.variants);
	}
	if (type.id === "dynamic" && !settings.bool("allow_experimental_dynamic_type")) {
		throw notAllowed(type, "Dynamic", "allow_experimental_dynamic_type");
	}
	if (type.id === "json" && !settings.bool("allow_experimental_json_type")) {
		throw notAllowed(type, "JSON", "allow_experimental_json_type");
	}
	if (settings.bool("validate_experimental_and_suspicious_types_inside_nested_types")) {
		for (const part of parts(type)) checkColumnType(part, settings);
	}
}

function checkVariants(type: DataType, variants: readonly DataType[]): void {
	for (const [i, one] of variants.entries()) {
		for (const other of variants.slice(i + 1)) {
			if (one.id === "bool" || other.id === "bool") continue;
			const common = tryLeastSupertype([one, other]);
			if (!common) continue;
			throw illegal(
				type,
				`variants '${one.name}' and '${other.name}' have similar types and working with values of these types may lead to ambiguity. Consider using common single variant '${common.name}' instead of these 2 variants or set setting allow_suspicious_variant_types = 1 in order to allow it`,
			);
		}
	}
}
