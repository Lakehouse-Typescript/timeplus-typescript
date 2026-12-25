import { type Column, setColumnFactory } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import { findHints, hintsSuffix } from "../common/hints.ts";
import { parseDataType } from "../parser/index.ts";
import {
	ArrayType,
	type DataType,
	DateTime64Type,
	DateTimeType,
	DecimalType,
	DynamicType,
	EnumType,
	FixedStringType,
	IntervalType,
	intervalUnits,
	LowCardinalityType,
	MapType,
	NullableType,
	quoteName,
	TupleType,
	types,
	VariantType,
	withCustomName,
} from "./data-type.ts";
import { dynamicTypesLimit, JsonType, maxPathsLimit } from "./json-type.ts";
import { parseTypeNode, type TypeArgument, type TypeNode } from "./type-text.ts";

export { parseTypeNode, type TypeArgument, type TypeNode } from "./type-text.ts";

type TypeMaker = (args: readonly TypeArgument[], node: TypeNode) => DataType;

const makers = new Map<string, TypeMaker>();
const aliases = new Map<string, string>();

/** Adds a type. Names are written in lower case. */
export function registerType(name: string, make: TypeMaker): void {
	makers.set(name, make);
}

function wrongArguments(message: string): never {
	throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", message);
}

function wrongStructure(message: string): never {
	throw new DbError("UNEXPECTED_AST_STRUCTURE", message);
}

/** A literal as Proton shows it in messages about types. */
function shownLiteral(arg: TypeArgument): string {
	if (arg.kind === "string") return `Literal_${quoteName(arg.value)}`;
	if (arg.kind === "number") return `Literal_${numberKind(arg.text)}_${arg.text}`;
	return arg.kind === "expression" && arg.expression.kind === "function" ? `Function_${arg.expression.name}` : arg.kind;
}

const numberKind = (text: string): string => (!/^[+-]?\d+$/.test(text) ? "float64" : text.startsWith("-") ? "int64" : "uint64");

function typeArgument(arg: TypeArgument): DataType {
	return arg.kind === "type" ? makeType(arg.type) : wrongStructure(`Unexpected AST element for data type: ${shownLiteral(arg)}.`);
}

/** The value of an integer from zero; undefined for anything else. */
function wholeNumber(arg: TypeArgument | undefined): number | undefined {
	return arg?.kind === "number" && numberKind(arg.text) === "uint64" ? arg.value : undefined;
}

/** The value of a parameter that Proton wants to be a literal of one type. */
function literalArgument(
	args: readonly TypeArgument[],
	index: number,
	name: string,
	type: string,
	literal: "UInt64" | "String",
): TypeArgument {
	const arg = args[index];
	if (literal === "UInt64" ? wholeNumber(arg) !== undefined : arg?.kind === "string") return arg!;
	const start = `Parameter #${index} '${name}' for ${type}`;
	if (arg?.kind !== "string" && arg?.kind !== "number") {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `${start} is missing, expected ${literal} literal`);
	}
	const found = arg.kind === "string" ? "string" : numberKind(arg.text);
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${start} has wrong type: ${found}, expected ${literal} literal`);
}

const textOf = (arg: TypeArgument | undefined): string | undefined => (arg?.kind === "string" ? arg.value : undefined);

/** Types that take a width in brackets as in MySQL, which means nothing. */
const typesWithWidth = new Set("uint8 uint16 uint32 uint64 int8 int16 int32 int64 float32 float64".split(" "));

for (const [name, type] of Object.entries(types)) {
	if (name === "set") continue;
	registerType(name, (args, node) => {
		if (name === "bool" || !node.args) return type;
		if (!typesWithWidth.has(name)) throw new DbError("DATA_TYPE_CANNOT_HAVE_ARGUMENTS", `Data type ${name} cannot have arguments`);
		if (name.startsWith("float")) {
			if (args.length > 2) {
				wrongArguments(
					`${name} data type family must not have more than two arguments - total number of digits and number of digits following the decimal point`,
				);
			}
		} else if (args.length > 1) wrongArguments(`${name} data type family must not have more than one argument - display width`);
		return type;
	});
}
registerType("string", (args) => {
	if (args.length > 1) wrongArguments("the string data type family mustn't have more than one argument - size in characters");
	if (args.length === 1 && wholeNumber(args[0]) === undefined) {
		wrongStructure("the string data type family may have only a number (positive integer) as its argument");
	}
	return types.string;
});
for (const unit of intervalUnits) {
	const name = `interval_${unit}`;
	registerType(name, (_, node) => {
		if (node.args) throw new DbError("DATA_TYPE_CANNOT_HAVE_ARGUMENTS", `Data type ${name} cannot have arguments`);
		return new IntervalType(unit);
	});
}

registerType("fixed_string", (args) => {
	if (args.length !== 1) wrongArguments("fixed_string data type family must have exactly one argument - size in bytes");
	const width = wholeNumber(args[0]);
	return new FixedStringType(
		width ? width : wrongStructure("fixed_string data type family must have a number (positive integer) as its argument"),
	);
});
registerType("datetime", (args) => {
	if (args.length === 0) return new DateTimeType();
	const scale = wholeNumber(args[0]);
	const timeZone = textOf(args[scale === undefined ? 0 : 1]);
	if (scale === undefined && timeZone === undefined) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Parameter #0 'scale' for DateTime has wrong type: , expected UInt64 literal");
	}
	return scale ? new DateTime64Type(scale, timeZone) : new DateTimeType(timeZone);
});
registerType("datetime32", (args) => {
	if (args.length === 0) return new DateTimeType();
	if (args.length > 1) wrongArguments("The datetime32 data type can optionally have only one argument - time zone name");
	return new DateTimeType(textOf(literalArgument(args, 0, "timezone", "datetime32", "String")));
});
registerType("datetime64", (args) => {
	if (args.length === 0) return new DateTime64Type(3);
	if (args.length > 2) wrongArguments("The datetime64 data type can optionally have two argument - scale and time zone name");
	return new DateTime64Type(wholeNumber(literalArgument(args, 0, "scale", "datetime64", "UInt64"))!, textOf(args[1]));
});

const integerValue = (arg: TypeArgument | undefined): number | undefined =>
	arg?.kind === "number" && Number.isInteger(arg.value) ? arg.value : undefined;

const twoArguments = "the decimal data type family must have exactly two arguments: precision and scale";
registerType("decimal", (args) => {
	if (args.length !== 2) wrongArguments(twoArguments);
	const precision = integerValue(args[0]);
	const scale = integerValue(args[1]);
	if (precision === undefined || scale === undefined || precision < 0) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "the decimal data type family must have two numbers as its arguments");
	}
	return new DecimalType(precision, scale);
});
for (const [name, precision] of [
	["decimal32", 9],
	["decimal64", 18],
	["decimal128", 38],
	["decimal256", 76],
] as const) {
	registerType(name, (args) => {
		if (args.length !== 1) wrongArguments(twoArguments);
		const scale = integerValue(args[0]);
		if (scale === undefined) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "the decimal data type family must have a two numbers as its arguments");
		}
		return new DecimalType(precision, scale);
	});
}

const enumForm = "of enum data type must be of form: 'name' = number or 'name', where name is string literal and number is an integer";

function makeEnum(id: "enum8" | "enum16" | undefined, args: readonly TypeArgument[]): DataType {
	if (args.length === 0) throw new DbError("EMPTY_DATA_PASSED", "enum data type cannot be empty");
	const values: [string, number][] = [];
	let next = 1;
	let numbered = 0;
	for (const arg of args) {
		if (arg.kind === "string") values.push([arg.value, next++]);
		else if (arg.kind === "equals" && Number.isInteger(arg.value)) {
			values.push([arg.key, arg.value]);
			// Without numbers behind the first one, the others count on from there.
			next = arg.value + 1;
			numbered++;
		} else wrongStructure(`Elements ${enumForm}`);
	}
	if (numbered > (args[0]!.kind === "equals" ? 1 : 0) && numbered !== args.length && args.length > 2) {
		wrongStructure(`All elements ${enumForm}`);
	}
	const chosen = id ?? (values.every(([, value]) => value >= -128 && value <= 127) ? "enum8" : "enum16");
	const limit = chosen === "enum8" ? 128 : 32768;
	for (const [name, value] of values) {
		if (value < -limit || value >= limit) {
			throw new DbError("ARGUMENT_OUT_OF_BOUND", `Value ${value} for element '${name}' exceeds range of ${chosen}`);
		}
	}
	return new EnumType(chosen, values);
}
registerType("enum", (args) => makeEnum(undefined, args));
registerType("enum8", (args) => makeEnum("enum8", args));
registerType("enum16", (args) => makeEnum("enum16", args));

registerType("array", ([element, ...rest]) => {
	if (!element || rest.length > 0) wrongArguments("array data type family must have exactly one argument - type of elements");
	return new ArrayType(typeArgument(element));
});
registerType("nullable", ([nested, ...rest]) => {
	if (!nested || rest.length > 0) wrongArguments("Nullable data type family must have exactly one argument - nested type");
	return new NullableType(typeArgument(nested));
});
registerType("low_cardinality", ([nested, ...rest]) => {
	if (!nested || rest.length > 0) wrongArguments("The low_cardinality data type family must have single argument - type of elements");
	return new LowCardinalityType(typeArgument(nested));
});
registerType("map", ([key, value, ...rest]) => {
	if (!key || !value || rest.length > 0) wrongArguments("map data type family must have two arguments: key and value types");
	return new MapType(typeArgument(key), typeArgument(value));
});

function tupleOf(args: readonly TypeArgument[]): TupleType {
	const elements: DataType[] = [];
	const names: string[] = [];
	for (const arg of args) {
		if (arg.kind === "named") {
			elements.push(makeType(arg.type));
			names.push(arg.name);
		} else elements.push(typeArgument(arg));
	}
	if (names.length > 0 && names.length !== elements.length) {
		throw new DbError("BAD_ARGUMENTS", "Names are specified not for all elements of tuple type");
	}
	return new TupleType(elements, names.length > 0 ? names : undefined);
}
registerType("tuple", tupleOf);
registerType("nested", (args) => {
	if (args.length === 0) throw new DbError("EMPTY_DATA_PASSED", "the nested cannot be empty");
	const elements = tupleOf(args);
	return withCustomName(new ArrayType(elements), elements.name.replace("tuple", "nested"));
});
registerType("variant", (args) => new VariantType(args.map(typeArgument)));
registerType("dynamic", (args) => {
	const [first] = args;
	if (!first) return new DynamicType();
	if (args.length > 1) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			"Dynamic data type can have only one optional argument - the maximum number of dynamic types in a form 'Dynamic(max_types=N)",
		);
	}
	const parameter = equalsArgument(first);
	const form = "Dynamic data type argument should be in a form 'max_types=N'";
	if (!parameter) throw new DbError("UNEXPECTED_AST_STRUCTURE", form);
	if (parameter.key !== "max_types") throw new DbError("UNEXPECTED_AST_STRUCTURE", `Unexpected identifier: ${parameter.key}. ${form}`);
	if (parameter.value === undefined || parameter.value > dynamicTypesLimit) {
		throw new DbError(
			"UNEXPECTED_AST_STRUCTURE",
			`'max_types' argument for Dynamic type should be a positive integer between 0 and ${dynamicTypesLimit}`,
		);
	}
	return new DynamicType(parameter.value);
});

/** Reads `key = value`. The value is undefined if it is not an integer from zero. */
function equalsArgument(arg: TypeArgument): { key: string; value: number | undefined; text: string } | undefined {
	if (arg.kind === "equals" && !arg.quoted) {
		return { key: arg.key, value: arg.value >= 0 ? arg.value : undefined, text: String(arg.value) };
	}
	if (arg.kind !== "expression" || arg.expression.kind !== "function" || arg.expression.name !== "equals") return undefined;
	const [name, value] = arg.expression.args;
	const text = value?.kind === "literal" ? String((value.value as { value?: unknown }).value) : "";
	return name?.kind === "identifier" ? { key: name.parts.join("."), value: undefined, text } : undefined;
}

registerType("json", (args) => {
	const typedPaths = new Map<string, DataType>();
	const skipPaths: string[] = [];
	const skipPatterns: string[] = [];
	const limits = { max_dynamic_types: undefined as number | undefined, max_dynamic_paths: undefined as number | undefined };
	for (const arg of args) {
		if (arg.kind === "named") {
			const type = makeType(arg.type);
			if (typedPaths.has(arg.name)) throw new DbError("BAD_ARGUMENTS", `Found duplicated path with type: ${arg.name}`);
			typedPaths.set(arg.name, type);
			continue;
		}
		if (arg.kind === "skip") {
			if (arg.pattern !== undefined) skipPatterns.push(arg.pattern);
			else skipPaths.push(arg.path!);
			continue;
		}
		const parameter = equalsArgument(arg);
		if (!parameter) throw new DbError("UNEXPECTED_AST_STRUCTURE", "Unexpected parameter in JSON type arguments");
		const { key, value, text } = parameter;
		if (key !== "max_dynamic_types" && key !== "max_dynamic_paths") {
			throw new DbError(
				"UNEXPECTED_AST_STRUCTURE",
				`Unexpected parameter in JSON type arguments: ${key}. Expected 'max_dynamic_types' or \`max_dynamic_paths\``,
			);
		}
		const limit = key === "max_dynamic_types" ? dynamicTypesLimit : maxPathsLimit;
		if (value === undefined || value > limit) {
			throw new DbError(
				"UNEXPECTED_AST_STRUCTURE",
				`'${key}' parameter for JSON type should be a positive integer between 0 and ${limit}. Got ${text}`,
			);
		}
		limits[key] = value;
	}
	return new JsonType({ typedPaths, skipPaths, skipPatterns, maxPaths: limits.max_dynamic_paths, maxTypes: limits.max_dynamic_types });
});

function alias(target: string, ...names: string[]): void {
	for (const name of names) aliases.set(name.toLowerCase(), target);
}
alias("bool", "boolean");
alias("ipv4", "inet4");
alias("ipv6", "inet6");
alias("string", "varchar");
alias("decimal", "numeric");
alias("int8", "byte");
alias("int16", "smallint");
alias("int32", "int", "integer");
alias("int64", "bigint");
alias("uint32", "uint");
alias("float32", "float");
alias("float64", "double");
alias("aggregate_function", "AggregateFunction");
alias("simple_aggregate_function", "SimpleAggregateFunction");

/** Types whose names may be written in any case. Aliases always may. */
const anyCase = new Set(
	"date,date32,datetime,datetime32,datetime64,decimal,decimal32,decimal64,decimal128,decimal256,ipv4,ipv6,json".split(","),
);

/** The registered name of a type, or `undefined`. */
export function resolveTypeName(name: string): string | undefined {
	if (makers.has(name)) return name;
	const lower = name.toLowerCase();
	return anyCase.has(lower) && makers.has(lower) ? lower : aliases.get(lower);
}

export function typeAliases(): ReadonlyMap<string, string> {
	return aliases;
}

export function typeNames(): string[] {
	return [...makers.keys()];
}

/** Makes a type out of its parts. */
export function makeType(node: TypeNode): DataType {
	const name = resolveTypeName(node.name);
	const make = name === undefined ? undefined : makers.get(name);
	if (!make) {
		const hints = hintsSuffix(findHints(node.name, [...makers.keys(), ...aliases.keys()]));
		throw new DbError("UNKNOWN_TYPE", `Unknown data type family: ${node.name}${hints}`);
	}
	return make(node.args ?? [], node);
}

const cache = new Map<string, DataType>();

/** The type with a name, for example `parseType("array(nullable(string))")`. */
export function parseType(text: string): DataType {
	const known = cache.get(text);
	if (known) return known;
	const type = makeType(parseTypeNode(text));
	if (cache.size > 10_000) cache.clear();
	cache.set(text, type);
	return type;
}

/** Reads the name of a type as ClickHouse writes it, such as `LowCardinality(String)`. */
export const parseClickhouseType = (text: string): DataType => makeType(parseDataType(text, { clickhouseCompatible: true }));

setColumnFactory((name): Column => parseType(name).createColumn());
