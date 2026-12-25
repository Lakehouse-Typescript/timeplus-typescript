/**
 * Functions that take arrays of keys and arrays of values, and combine the values of each key:
 * `sum_mapped_arrays`, `min_mapped_arrays`, `max_mapped_arrays`, `sum_map_with_overflow` and `sum_map_filtered`.
 */
import {
	type ArrayBuilder,
	type Column,
	type ColumnArray,
	type ColumnBuilder,
	type ColumnTuple,
	type TupleBuilder,
	type Value,
	VariantValue,
} from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { ArrayType, type DataType, type DecimalType, isDecimal, isFloat, NullableType, TupleType, types } from "../types/index.ts";
import type { AggregateFunction } from "./aggregate-function.ts";
import { numericWidth } from "./numbers.ts";
import {
	BoundAggregate,
	badGet,
	type Call,
	defineAggregate,
	getFloat,
	getString,
	getUnsigned,
	illegalType,
	isIntegerParameter,
	noParameters,
	parameterKind,
	type RowStep,
	wrongCount,
} from "./support.ts";
import { type ValueCodec, valueCodec } from "./value-codec.ts";
import { type NumberKind, numberKindOf, typeOfKind, wrapperOf } from "./value-list.ts";

interface Entry {
	readonly key: Value;
	readonly values: Value[];
	/** Which of the values were read from bytes; only kept for short decimals, see {@link shortDecimalCodec}. */
	readonly read?: Set<number>;
}

interface Entries {
	map: Map<Value, Entry>;
}

type Operation = "sum" | "min" | "max";

/** How values of a type are combined, written and given out. */
interface ValueKind {
	combine(a: Value, b: Value): Value;
	readonly codec: ValueCodec;
	readonly plainCodec: ValueCodec;
	append(value: Value, output: ColumnBuilder): void;
	/** Whether keys whose values are all like this one are left out of sums. */
	isZero(value: Value): boolean;
	readonly isShortDecimal: boolean;
}

/** Integers with up to 64 bits are added as numbers while they are safe and then as bigints with 64 bits. */
function addIntegers(signed: boolean): (a: Value, b: Value) => Value {
	const wrap = signed ? BigInt.asIntN : BigInt.asUintN;
	return (a, b) => {
		if (typeof a === "number" && typeof b === "number") {
			const sum = a + b;
			if (Number.isSafeInteger(sum)) return sum;
		}
		return wrap(64, BigInt(a as number | bigint) + BigInt(b as number | bigint));
	};
}

/**
 * Proton writes 16 bytes for each decimal, whatever its width. For shorter ones there is the scale behind the value and then what
 * is in memory; the longest ones lose their upper half.
 */
function shortDecimalCodec(type: DecimalType): ValueCodec {
	const width = Number(type.kind.slice(1)) / 8;
	const wrap = wrapperOf(type.kind as NumberKind);
	return {
		...valueCodec(type),
		write(value, output) {
			const start = output.length;
			for (let rest = BigInt(value as number | bigint), i = 0; i < Math.min(width, 16); i += 4, rest >>= 32n) {
				output.u32(Number(BigInt.asUintN(32, rest)));
			}
			if (width < 16) output.u32(type.scale);
			while (output.length < start + 16) output.u8(0);
		},
		read(input) {
			const whole = input.u64() | (input.u64() << 64n);
			if (width === 4) return wrap(Number(BigInt.asIntN(32, whole)));
			return width === 8 ? BigInt.asIntN(64, whole) : BigInt.asIntN(128, whole);
		},
	};
}

function integerCodec(signed: boolean, isSmall: boolean): ValueCodec {
	const codec = valueCodec(signed ? types.int64 : types.uint64);
	return {
		...codec,
		write: (value, output) => output.u64(BigInt.asUintN(64, BigInt(value as number | bigint))),
		read(input) {
			const value = codec.read(input) as bigint;
			return isSmall && BigInt.asIntN(53, value) === value ? Number(value) : value;
		},
	};
}

function valueKind(type: DataType, operation: Operation, resultType: DataType): ValueKind {
	const plainCodec = valueCodec(type);
	const { compare } = plainCodec;
	const width = numericWidth(type);
	const isNumber = width > 0 && !type.id.startsWith("enum");
	const isInteger = isNumber && !isFloat(type);
	const signed = isInteger && numberKindOf(type).startsWith("i");
	let codec = plainCodec;
	let add = (a: Value, b: Value): Value => ((a as number) + (b as number)) as Value;
	let append = (value: Value, output: ColumnBuilder): void => output.append(value);
	if (isInteger && width <= 8) {
		codec = integerCodec(signed, width < 8);
		add = addIntegers(signed);
		const kind = numberKindOf(resultType);
		const wrap = wrapperOf(kind);
		append =
			kind === "u64" || kind === "i64"
				? (value, output) => output.append(BigInt(value as number | bigint))
				: (value, output) => output.append(wrap(Number(BigInt.asIntN(32, BigInt(value as number | bigint)))));
	} else if (isNumber || isDecimal(type) || type.id === "datetime64") {
		if (isDecimal(type)) codec = shortDecimalCodec(type);
		else if (isFloat(type)) codec = valueCodec(types.float64);
		if (!isFloat(type)) {
			const wrap = wrapperOf(numberKindOf(type));
			add = (a, b) => wrap(((a as number) + (b as number)) as number);
		}
	}
	const choice = operation === "max" ? 1 : -1;
	return {
		combine: operation === "sum" ? add : (a, b) => (compare(b, a) === choice ? b : a),
		codec,
		plainCodec,
		append,
		isZero: (value) => value === 0 || value === 0n,
		isShortDecimal: isDecimal(type) && Number((type as DecimalType).kind.slice(1)) !== 128,
	};
}

interface Options {
	/** The name that the function gives itself, which is not always the one it is called by. */
	readonly name: string;
	readonly operation: Operation;
	/** Whether results have the type of the arguments. */
	readonly keepsType: boolean;
	readonly isFiltered: boolean;
}

/** The plain or the longest type for sums of a type; nothing if there is none. */
function promoted(type: DataType): DataType | undefined {
	if (isDecimal(type)) return type;
	const width = numericWidth(type);
	if (width === 0 || type.id.startsWith("enum")) return undefined;
	if (isFloat(type)) return types.float64;
	const kind = numberKindOf(type);
	return width > 8 ? type : typeOfKind(kind.startsWith("i") ? "i64" : "u64");
}

const withoutNullable = (type: DataType): DataType => (type instanceof NullableType ? type.nested : type);

function resultTypeOf(type: DataType, { name, operation, keepsType }: Options): DataType {
	const plain = withoutNullable(type);
	if (operation === "sum" && !promoted(plain) && plain.id !== "datetime64") {
		illegalType(`Values for ${name} cannot be summed, passed type ${type.name}`);
	}
	if (keepsType) {
		if (plain.id === "nothing") illegalType(`Cannot calculate ${name} of type ${type.name}`);
		return plain;
	}
	return promoted(plain) ?? illegalType(`Values for ${name} are expected to be numeric, float or decimal, passed type ${type.name}`);
}

class MappedArraysFunction extends BoundAggregate<Entries> {
	readonly resultType: DataType;
	override readonly version: number;
	readonly #options: Options;
	readonly #filter: readonly Value[] | undefined;
	readonly #kept: ReadonlySet<Value> | undefined;
	readonly #isTuple: boolean;
	readonly #keyType: DataType;
	readonly #keyCodec: ValueCodec;
	readonly #kinds: readonly ValueKind[];
	readonly #areNullable: readonly boolean[];

	constructor(call: Call, options: Options, version = 1) {
		super(options.name, call.types);
		const [first] = call.types as [DataType];
		this.#isTuple = first instanceof TupleType && call.types.length === 1;
		const [keyType, ...valueTypes] = partsOf(call.types).map((type) => (type as ArrayType).nested) as [DataType, ...DataType[]];
		const results = valueTypes.map((type) => resultTypeOf(type, options));
		this.resultType = new TupleType([keyType, ...results].map((type) => new ArrayType(type)));
		this.#options = options;
		this.version = version;
		this.#keyType = keyType;
		this.#keyCodec = valueCodec(keyType);
		this.#areNullable = valueTypes.map((type) => type instanceof NullableType);
		this.#kinds = valueTypes.map((type, i) => valueKind(withoutNullable(type), options.operation, results[i]!));
		if (options.isFiltered) {
			this.#filter = filterOf(call.parameters, options.name);
			this.#kept = new Set(this.#filter.map((value) => keyFrom(keyType, value)).filter((value) => !Number.isNaN(value)));
		} else noParameters({ ...call, name: options.name });
	}

	override withVersion(version: number): AggregateFunction {
		const parameters = this.#filter ? [this.#filter as Value] : [];
		const call = { name: this.name, types: this.argumentTypes, parameters } as unknown as Call;
		return new MappedArraysFunction(call, this.#options, version) as AggregateFunction;
	}

	create(): Entries {
		return { map: new Map() };
	}

	/** Looks a key up as `std::map` does: nan takes the first entry, and is the only key if it comes first. */
	#find({ map }: Entries, key: Value): Entry | undefined {
		const entry = map.get(key);
		if (entry || !isFloat(this.#keyType) || map.size === 0) return entry;
		if (Number.isNaN(key)) return this.#sorted(map)[0];
		return map.size === 1 ? map.get(Number.NaN) : undefined;
	}

	#sorted(map: Map<Value, Entry>): Entry[] {
		const { compare } = this.#keyCodec;
		return [...map.values()].sort((a, b) => compare(a.key, b.key));
	}

	bind(args: readonly Column[]): RowStep<Entries> {
		const columns = (this.#isTuple ? (args[0] as ColumnTuple).elements : args) as readonly ColumnArray[];
		const [keys, ...values] = columns as [ColumnArray, ...ColumnArray[]];
		const kinds = this.#kinds;
		return (state, row) => {
			const start = keys.offsets[row]!;
			const size = keys.offsets[row + 1]! - start;
			for (let i = 0; i < values.length; i++) {
				const { offsets, data } = values[i]!;
				const from = offsets[row]!;
				if (offsets[row + 1]! - from !== size) fail("BAD_ARGUMENTS", "Sizes of keys and values arrays do not match");
				const { combine } = kinds[i]!;
				for (let j = 0; j < size; j++) {
					const key = keys.data.get(start + j);
					if (this.#kept && !this.#kept.has(key)) continue;
					const value = data.get(from + j);
					const entry = this.#find(state, key);
					if (!entry) {
						const list = new Array<Value>(values.length).fill(null);
						list[i] = value;
						state.map.set(key, { key, values: list });
					} else if (value !== null) {
						const last = entry.values[i]!;
						entry.values[i] = last === null ? value : combine(last, value);
					}
				}
			}
		};
	}

	merge(state: Entries, other: Entries): void {
		for (const { key, values, read } of this.#sorted(other.map)) {
			const entry = this.#find(state, key);
			if (!entry) {
				state.map.set(key, { key, values: values.slice(), ...(read && { read }) });
				continue;
			}
			// a null stays one here
			values.forEach((value, i) => {
				const last = entry.values[i]!;
				if (value !== null && last !== null) entry.values[i] = this.#kinds[i]!.combine(last, value);
			});
		}
	}

	#isEmpty({ values, read }: Entry): boolean {
		return values.every((value, i) => value === null || (!this.#areNullable[i] && !read?.has(i) && this.#kinds[i]!.isZero(value)));
	}

	result({ map }: Entries, output: ColumnBuilder): void {
		if (this.#options.operation === "sum") for (const [id, entry] of map) if (this.#isEmpty(entry)) map.delete(id);
		const tuple = output as TupleBuilder;
		const [keys, ...values] = tuple.elements as [ArrayBuilder, ...ArrayBuilder[]];
		for (const entry of this.#sorted(map)) {
			keys.data.append(entry.key);
			entry.values.forEach((value, i) => {
				if (value === null) values[i]!.data.appendDefault();
				else this.#kinds[i]!.append(value, values[i]!.data);
			});
		}
		for (const array of [keys, ...values]) array.commit();
		tuple.commit();
	}

	serialize({ map }: Entries, output: ByteWriter): void {
		output.varUInt(map.size);
		for (const { key, values } of this.#sorted(map)) {
			this.#keyCodec.write(key, output);
			values.forEach((value, i) => {
				if (this.#areNullable[i]) output.u8(value === null ? 1 : 0);
				if (value !== null) this.#codecOf(i).write(value, output);
			});
		}
	}

	#codecOf(index: number): ValueCodec {
		const { codec, plainCodec } = this.#kinds[index]!;
		return this.version === 0 ? plainCodec : codec;
	}

	deserialize(input: ByteReader): Entries {
		const state = this.create();
		const size = input.varUInt();
		const decimals = this.version === 0 ? [] : this.#kinds.flatMap((kind, i) => (kind.isShortDecimal ? [i] : []));
		for (let n = 0; n < size; n++) {
			const key = this.#keyCodec.read(input);
			const values = this.#kinds.map((_, i) => (this.#areNullable[i] && input.u8() !== 0 ? null : this.#codecOf(i).read(input)));
			state.map.set(key, { key, values, ...(decimals.length > 0 && { read: new Set(decimals) }) });
		}
		return state;
	}

	override clone({ map }: Entries): Entries {
		return { map: new Map(Array.from(map, ([id, entry]) => [id, { ...entry, values: entry.values.slice() }])) };
	}
}

/** The array types of keys and values, which may come together as one tuple. */
function partsOf(list: readonly DataType[]): readonly DataType[] {
	const [first] = list;
	return list.length === 1 && first instanceof TupleType ? first.elements : list;
}

function filterOf(parameters: readonly Value[], name: string): readonly Value[] {
	if (parameters.length !== 1) wrongCount(`Aggregate function '${name}' requires exactly one parameter of array type`);
	const [list] = parameters as [Value];
	return Array.isArray(list) ? (list as Value[]) : illegalType(`Aggregate function ${name} requires an array as a parameter`);
}

/** The value of a parameter with a type of its own, such as `1::uint256`. */
function exactly(value: Value, wanted: string): Value {
	return value instanceof VariantValue && parameterKind(value) === wanted.toLowerCase() ? value.value : badGet(value, wanted);
}

/** A parameter as a key (`safeGet`). Integers are cut down to the width of the keys. */
function keyFrom(type: DataType, value: Value): Value {
	if (isFloat(type)) return type.id === "float32" ? Math.fround(getFloat(value)) : getFloat(value);
	if (/string$/.test(type.id)) return getString(value);
	if (isDecimal(type)) return exactly(value, `Decimal${type.kind.slice(1)}`);
	if (type.id === "datetime64") return exactly(value, "Decimal64");
	const special = { uuid: "UUID", ipv4: "IPv4", ipv6: "IPv6" }[type.id as string];
	if (special) return exactly(value, special);
	const kind = numberKindOf(type);
	const signed = kind.startsWith("i");
	if (kind.length === 4) return exactly(value, `${signed ? "Int" : "UInt"}${kind.slice(1)}`);
	if (signed && !(isIntegerParameter(value) && value < 0)) return badGet(value, "Int64");
	const integer = signed ? BigInt(value as number | bigint) : getUnsigned(value);
	return kind === "u64" || kind === "i64" ? integer : wrapperOf(kind)(Number(BigInt.asIntN(32, integer)));
}

const isKey = (type: DataType): boolean =>
	numericWidth(type) > 0 || isDecimal(type) || /^(date|datetime|datetime64|uuid|ipv4|ipv6|string|fixed_string)$/.test(type.id);

function checkArguments({ name, types: argumentTypes }: Call): void {
	const [first] = argumentTypes as [DataType];
	if (argumentTypes.length === 1 && !(first instanceof TupleType)) {
		illegalType(`When function ${name} gets one argument it must be a tuple`);
	}
	const parts = partsOf(argumentTypes);
	if (parts.length < 2) {
		wrongCount(`Aggregate function ${name} requires at least two arguments of array type or one argument of tuple of two arrays`);
	}
	parts.forEach((type, i) => {
		if (type instanceof ArrayType) return;
		illegalType(
			i === 0
				? `First argument for function ${name} must be an array, not ${type.name}`
				: `Argument #${i} for function ${name} must be an array.`,
		);
	});
	if (!isKey((parts[0] as ArrayType).nested)) illegalType(`Illegal type of argument for aggregate function ${name}`);
}

export function registerMappedArrays(): void {
	const functions: Readonly<Record<string, Options>> = {
		sum_mapped_arrays: { name: "sum_map", operation: "sum", keepsType: false, isFiltered: false },
		min_mapped_arrays: { name: "min_map", operation: "min", keepsType: true, isFiltered: false },
		max_mapped_arrays: { name: "max_map", operation: "max", keepsType: true, isFiltered: false },
		sum_map_with_overflow: { name: "sum_map_with_overflow", operation: "sum", keepsType: true, isFiltered: false },
		sum_map_filtered: { name: "sum_map_filtered", operation: "sum", keepsType: false, isFiltered: true },
		sum_map_filtered_with_overflow: { name: "sum_map_filtered_with_overflow", operation: "sum", keepsType: true, isFiltered: true },
	};
	for (const [name, options] of Object.entries(functions)) {
		defineAggregate(name, (call) => {
			checkArguments(call);
			return new MappedArraysFunction(call, options);
		});
	}
}
