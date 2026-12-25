import { type Column, setColumnFactory } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import type { Expression } from "../parser/ast.ts";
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
	TupleType,
	types,
	VariantType,
} from "./data-type.ts";

/** A type as it was written: a name and what stands in its brackets. */
export interface TypeNode {
	name: string;
	/** Absent if there are no brackets. */
	args?: TypeArgument[];
}

export type TypeArgument =
	| { kind: "type"; type: TypeNode }
	/** Element of a tuple or path of a json type: `name type`. */
	| { kind: "named"; name: string; type: TypeNode }
	| { kind: "number"; value: number; text: string }
	| { kind: "string"; value: string }
	/** Parameter of an aggregate function. */
	| { kind: "array"; elements: TypeArgument[] }
	/** `'name' = 1` of an enum, or `key = value` of dynamic and json, where the key is not in quotes. */
	| { kind: "equals"; key: string; value: number; quoted?: boolean }
	/** `SKIP path` or `SKIP REGEXP 'pattern'` of a json type. */
	| { kind: "skip"; path?: string; parts?: string[]; pattern?: string }
	/** Anything else, which no type can have as an argument. */
	| { kind: "expression"; expression: Expression };

type TypeMaker = (args: readonly TypeArgument[], node: TypeNode) => DataType;

const makers = new Map<string, TypeMaker>();
const aliases = new Map<string, string>();

/** Adds a type. Names are written in lower case. */
export function registerType(name: string, make: TypeMaker): void {
	makers.set(name, make);
}

function wrongArguments(name: string, message: string): never {
	throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `${name} data type family must have ${message}`);
}

function typeArgument(name: string, arg: TypeArgument | undefined): DataType {
	if (arg?.kind === "type") return makeType(arg.type);
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Data type ${name} takes types as arguments`);
}

function numberArgument(name: string, arg: TypeArgument | undefined, what: string): number {
	if (arg?.kind === "number" && Number.isInteger(arg.value) && arg.value >= 0) return arg.value;
	throw new DbError("UNEXPECTED_AST_STRUCTURE", `${name} data type family must have a number (positive integer) as its ${what}`);
}

function stringArgument(name: string, arg: TypeArgument | undefined, what: string): string | undefined {
	if (arg === undefined) return undefined;
	if (arg.kind === "string") return arg.value;
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Argument ${what} of data type ${name} must be a string literal`);
}

for (const [name, type] of Object.entries(types)) {
	if (name === "set") continue;
	registerType(name, (args) => {
		if (args.length > 0) throw new DbError("DATA_TYPE_CANNOT_HAVE_ARGUMENTS", `Data type ${name} cannot have arguments`);
		return type;
	});
}
for (const unit of intervalUnits) registerType(`interval_${unit}`, () => new IntervalType(unit));

registerType("fixed_string", (args) => {
	if (args.length !== 1) wrongArguments("FixedString", "exactly one argument - size in bytes");
	return new FixedStringType(numberArgument("FixedString", args[0], "argument"));
});
registerType("datetime", (args) => {
	if (args.length > 1) wrongArguments("datetime", "at most one argument - time zone");
	const [first] = args;
	if (first?.kind === "number") return first.value === 0 ? new DateTimeType() : new DateTime64Type(first.value);
	return new DateTimeType(stringArgument("datetime", first, "timezone"));
});
registerType("datetime32", (args) => {
	if (args.length > 1) wrongArguments("datetime32", "at most one argument - time zone");
	return new DateTimeType(stringArgument("datetime32", args[0], "timezone"));
});
registerType("datetime64", (args) => {
	if (args.length > 2) wrongArguments("datetime64", "optional second argument - time zone name");
	return new DateTime64Type(
		args.length === 0 ? 3 : numberArgument("datetime64", args[0], "scale"),
		stringArgument("datetime64", args[1], "timezone"),
	);
});
registerType("decimal", (args) => {
	if (args.length !== 2) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			"the decimal data type family must have exactly two arguments: precision and scale",
		);
	}
	const precision = numberArgument("Decimal", args[0], "precision");
	return new DecimalType(precision, numberArgument("Decimal", args[1], "scale"));
});
for (const [name, precision] of [
	["decimal32", 9],
	["decimal64", 18],
	["decimal128", 38],
	["decimal256", 76],
] as const) {
	registerType(name, (args) => {
		if (args.length !== 1) wrongArguments(name, "exactly one argument: scale");
		return new DecimalType(precision, numberArgument(name, args[0], "scale"));
	});
}

function makeEnum(id: "enum8" | "enum16" | undefined, args: readonly TypeArgument[]): DataType {
	if (args.length === 0) throw new DbError("EMPTY_DATA_PASSED", "Enum data type cannot be empty");
	const values: [string, number][] = [];
	let next = 1;
	for (const arg of args) {
		if (arg.kind === "string") values.push([arg.value, next++]);
		else if (arg.kind === "equals") {
			values.push([arg.key, arg.value]);
			next = arg.value + 1;
		} else {
			throw new DbError(
				"UNEXPECTED_AST_STRUCTURE",
				"Elements of Enum data type must be of form: 'name' = number or 'name', where name is string literal and number is an integer",
			);
		}
	}
	const chosen = id ?? (values.every(([, value]) => value >= -128 && value <= 127) ? "enum8" : "enum16");
	const limit = chosen === "enum8" ? 128 : 32768;
	for (const [name, value] of values) {
		if (value < -limit || value >= limit) {
			throw new DbError(
				"ARGUMENT_OUT_OF_BOUND",
				`Value ${value} for element '${name}' exceeds range of ${chosen === "enum8" ? "Enum8" : "Enum16"}`,
			);
		}
	}
	return new EnumType(chosen, values);
}
registerType("enum", (args) => makeEnum(undefined, args));
registerType("enum8", (args) => makeEnum("enum8", args));
registerType("enum16", (args) => makeEnum("enum16", args));

registerType("array", (args) => {
	if (args.length !== 1) wrongArguments("Array", "exactly one argument - type of elements");
	return new ArrayType(typeArgument("Array", args[0]));
});
registerType("nullable", (args) => {
	if (args.length !== 1) wrongArguments("Nullable", "exactly one argument - nested type");
	return new NullableType(typeArgument("Nullable", args[0]));
});
registerType("low_cardinality", (args) => {
	if (args.length !== 1) wrongArguments("LowCardinality", "single argument - type of elements");
	return new LowCardinalityType(typeArgument("LowCardinality", args[0]));
});
registerType("map", (args) => {
	if (args.length !== 2) wrongArguments("Map", "two arguments: key and value types");
	const key = typeArgument("Map", args[0]);
	const value = typeArgument("Map", args[1]);
	if (key.id === "nullable" || (key instanceof LowCardinalityType && key.nested.id === "nullable")) {
		throw new DbError("BAD_ARGUMENTS", `Map cannot have a key of type ${key.name}`);
	}
	return new MapType(key, value);
});

function tupleOf(args: readonly TypeArgument[]): TupleType {
	const elements: DataType[] = [];
	const names: string[] = [];
	for (const arg of args) {
		if (arg.kind === "named") {
			elements.push(makeType(arg.type));
			names.push(arg.name);
		} else elements.push(typeArgument("Tuple", arg));
	}
	if (names.length > 0 && names.length !== elements.length) {
		throw new DbError("BAD_ARGUMENTS", "Names are specified not for all elements of Tuple type");
	}
	return new TupleType(elements, names.length > 0 ? names : undefined);
}
registerType("tuple", tupleOf);
registerType("nested", (args) => {
	if (args.length === 0) throw new DbError("EMPTY_DATA_PASSED", "Nested cannot be empty");
	if (args.some((arg) => arg.kind !== "named"))
		throw new DbError("BAD_ARGUMENTS", "Data type Nested accepts only pairs with name and type");
	return new ArrayType(tupleOf(args));
});
registerType("variant", (args) => {
	if (args.length === 0) wrongArguments("Variant", "at least one argument - type of the variant");
	return new VariantType(
		args.map((arg) => {
			const type = typeArgument("Variant", arg);
			if (type.id === "nullable" || type.id === "variant" || type.id === "dynamic") {
				throw new DbError("BAD_ARGUMENTS", "Nullable/LowCardinality(Nullable)/Variant/Dynamic types are not allowed inside Variant type");
			}
			return type;
		}),
	);
});
registerType("dynamic", (args) => {
	const [first] = args;
	if (!first) return new DynamicType();
	if (args.length > 1 || first.kind !== "equals" || first.key !== "max_types") {
		throw new DbError("UNEXPECTED_AST_STRUCTURE", "Dynamic data type argument should be in a form 'max_types=N'");
	}
	if (first.value < 0 || first.value > 254) {
		throw new DbError("BAD_ARGUMENTS", "'max_types' argument for Dynamic type should be a positive integer between 0 and 254");
	}
	return new DynamicType(first.value);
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
	if (!make) throw new DbError("UNKNOWN_TYPE", `Unknown data type family: ${node.name}`);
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

/** Reads the text of a type into its parts. */
export function parseTypeNode(text: string): TypeNode {
	const parser = new TypeTextParser(text);
	const node = parser.type();
	parser.end();
	return node;
}

class TypeTextParser {
	readonly #text: string;
	#at = 0;

	constructor(text: string) {
		this.#text = text;
	}

	#fail(): never {
		throw new DbError(
			"SYNTAX_ERROR",
			`Cannot parse data type "${this.#text}": Syntax error at position ${this.#at + 1}: ${this.#text.slice(this.#at, this.#at + 40)}`,
		);
	}

	#space(): void {
		while (this.#at < this.#text.length && /\s/.test(this.#text[this.#at]!)) this.#at++;
	}

	#match(pattern: RegExp): string | undefined {
		this.#space();
		const sticky = new RegExp(pattern.source.replace(/^\^/, ""), `${pattern.flags.replace(/[gy]/g, "")}y`);
		sticky.lastIndex = this.#at;
		const found = sticky.exec(this.#text);
		if (!found) return undefined;
		this.#at = sticky.lastIndex;
		return found[0];
	}

	#quoted(quote: string): string {
		this.#at++;
		let value = "";
		for (;;) {
			const char = this.#text[this.#at++];
			if (char === undefined) this.#fail();
			if (char === quote) {
				if (this.#text[this.#at] !== quote) return value;
				value += quote;
				this.#at++;
			} else if (char === "\\") {
				const next = this.#text[this.#at++];
				if (next === undefined) this.#fail();
				if (next === "x") {
					value += String.fromCharCode(Number.parseInt(this.#text.slice(this.#at, this.#at + 2), 16));
					this.#at += 2;
				} else value += { n: "\n", t: "\t", r: "\r", "0": "\0", b: "\b", f: "\f", a: "\x07", v: "\v", e: "\x1b" }[next] ?? next;
			} else value += char;
		}
	}

	#identifier(): string | undefined {
		this.#space();
		const char = this.#text[this.#at];
		if (char === "`" || char === '"') return this.#quoted(char);
		return this.#match(/[a-zA-Z_\x80-\xff][a-zA-Z0-9_$\x80-\xff]*/);
	}

	end(): void {
		this.#space();
		if (this.#at < this.#text.length) this.#fail();
	}

	type(): TypeNode {
		const name = this.#identifier();
		if (name === undefined) this.#fail();
		if (this.#match(/\(/) === undefined) return { name };
		const args: TypeArgument[] = [];
		if (this.#match(/\)/) !== undefined) return { name, args };
		do args.push(this.#argument(name));
		while (this.#match(/,/) !== undefined);
		if (this.#match(/\)/) === undefined) this.#fail();
		return { name, args };
	}

	#argument(owner: string): TypeArgument {
		this.#space();
		const start = this.#at;
		if (this.#match(/\[/) !== undefined) {
			const elements: TypeArgument[] = [];
			if (this.#match(/\]/) !== undefined) return { kind: "array", elements };
			do elements.push(this.#argument(owner));
			while (this.#match(/,/) !== undefined);
			if (this.#match(/\]/) === undefined) this.#fail();
			return { kind: "array", elements };
		}
		if (this.#text[this.#at] === "'") {
			const value = this.#quoted("'");
			if (this.#match(/=/) === undefined) return { kind: "string", value };
			const number = this.#match(/[+-]?\d+/);
			if (number === undefined) this.#fail();
			return { kind: "equals", key: value, value: Number(number) };
		}
		const number = this.#match(/[+-]?\d+(?:\.\d*)?(?:e[+-]?\d+)?/i);
		if (number !== undefined) return { kind: "number", value: Number(number), text: number };
		if (owner.toLowerCase() === "json") {
			if (this.#match(/skip\s+regexp\s+/i) !== undefined) {
				this.#space();
				if (this.#text[this.#at] !== "'") this.#fail();
				return { kind: "skip", pattern: this.#quoted("'") };
			}
			if (this.#match(/skip\s+/i) !== undefined) return { kind: "skip", path: this.#path() };
		}
		const equals = this.#match(/[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*\d+/);
		if (equals !== undefined) {
			const [key, value] = equals.split("=") as [string, string];
			return { kind: "equals", key: key.trim(), value: Number(value) };
		}
		// `name type` if another type follows the first word, else a type
		const first = owner.toLowerCase() === "json" ? this.#path() : this.#identifier();
		if (first === undefined) this.#fail();
		this.#space();
		const next = this.#text[this.#at];
		if (next !== undefined && next !== "," && next !== ")" && next !== "(") {
			this.#at = start;
			if (owner.toLowerCase() === "json") this.#path();
			else this.#identifier();
			return { kind: "named", name: first, type: this.type() };
		}
		this.#at = start;
		return { kind: "type", type: this.type() };
	}

	#path(): string {
		const parts: string[] = [];
		do {
			const part = this.#identifier();
			if (part === undefined) this.#fail();
			parts.push(part);
		} while (this.#match(/\./) !== undefined);
		return parts.join(".");
	}
}

setColumnFactory((name): Column => parseType(name).createColumn());
