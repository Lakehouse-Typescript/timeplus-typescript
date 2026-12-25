import { type Column, ColumnFixedString, ColumnNullable, ColumnTuple, ColumnVector } from "../../columns/index.ts";
import { ByteReader } from "../../common/bytes.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { readIpv4, readIpv6 } from "../../serialization/quoted.ts";
import {
	ArrayType,
	type DataType,
	FixedStringType,
	isNullable,
	makeNullable,
	removeNullable,
	TupleType,
	types,
} from "../../types/index.ts";
import { type OnBadText, valuesToText } from "../core/convert-text.ts";
import { dataOf, register } from "../core/define.ts";
import { textsToIpv4, textsToIpv6 } from "../core/ip-text.ts";
import { nullMap, withoutNulls } from "../core/nulls.ts";
import type { FunctionDefinition } from "../function.ts";
import { textsOf } from "../text/texts.ts";
import { hexValues } from "./uuids.ts";

/** Internet and hardware addresses. An ipv6 column has 16 bytes for each row, in the order of the network. */

const illegal = (type: DataType, name: string, which = "argument", expected = "") =>
	new DbError(
		"ILLEGAL_TYPE_OF_ARGUMENT",
		`Illegal type ${type.name} of ${which} of function ${name}${expected && `, expected ${expected}`}`,
	);

const strings = new ArrayType(types.string);
const isIpv6Bytes = (type: DataType) => type.id === "ipv6" || (type instanceof FixedStringType && type.width === 16);
const ipv4Numbers = new Set(["ipv4", "uint8", "uint16", "uint32"]);

/** The numbers of a column as those of an ipv4 column. */
function toUint32(column: Column): ColumnVector {
	const { data } = column.full() as ColumnVector;
	return new ColumnVector("u32", data instanceof Uint32Array ? data : Uint32Array.from(data as Uint8Array));
}

function ipv4NumToString(name: string, hidesLast: boolean): FunctionDefinition {
	return {
		name,
		aliases: hidesLast ? [] : ["INET_NTOA"],
		arity: 1,
		injective: !hidesLast,
		dynamicResult: types.string,
		returnType([arg]) {
			if (ipv4Numbers.has(arg!.type.id)) return types.string;
			throw illegal(arg!.type, name, "first argument", "ipv4 or uint8 or uint16 or uint32");
		},
		execute([arg], type, rows) {
			const numbers = toUint32(arg!.column);
			if (!hidesLast) return valuesToText(numbers, types.ipv4, rows);
			const builder = type.builder(rows);
			for (const address of numbers.data as Uint32Array) {
				builder.append(`${address >>> 24}.${(address >>> 16) & 255}.${(address >>> 8) & 255}.xxx`);
			}
			return builder.finish();
		},
	};
}

/** Reads addresses. The same function exists in three kinds, which differ in what they do with bad texts. */
function stringToNum(
	name: string,
	alias: string,
	fits: (type: DataType) => boolean,
	resultType: DataType,
	read: typeof textsToIpv4,
): FunctionDefinition[] {
	return (["throw", "default", "null"] as const).map((onBad): FunctionDefinition => {
		const fullName = onBad === "throw" ? name : `${name}_or_${onBad}`;
		return {
			name: fullName,
			aliases: onBad === "throw" ? [alias] : [],
			arity: 1,
			ownNulls: true,
			returnType([arg]) {
				const { type } = arg!;
				if (!fits(removeNullable(type))) throw illegal(type, fullName);
				return onBad === "null" || isNullable(type) ? makeNullable(resultType) : resultType;
			},
			execute([arg], _type, rows, { settings }) {
				const column = arg!.column.full();
				const nulls = nullMap(column);
				const mode: OnBadText = onBad === "throw" && settings.bool("cast_ipv4_ipv6_default_on_conversion_error") ? "default" : onBad;
				const result = read(withoutNulls(column), rows, mode, nulls);
				return nulls && !(result instanceof ColumnNullable) ? new ColumnNullable(result, nulls) : result;
			},
		};
	});
}

register(
	ipv4NumToString("ipv4_num_to_string", false),
	ipv4NumToString("ipv4_num_to_string_class_c", true),
	...stringToNum("ipv4_string_to_num", "INET_ATON", ({ id }) => id === "string", types.uint32, textsToIpv4),
	...stringToNum(
		"ipv6_string_to_num",
		"INET6_ATON",
		({ id }) => id === "string" || id === "fixed_string",
		new FixedStringType(16),
		textsToIpv6,
	),
	{
		name: "ipv6_num_to_string",
		aliases: ["INET6_NTOA"],
		arity: 1,
		injective: true,
		dynamicResult: types.string,
		returnType([arg]) {
			if (isIpv6Bytes(arg!.type)) return types.string;
			throw illegal(arg!.type, "ipv6_num_to_string", "argument", "ipv6 or fixed_string(16)");
		},
		execute: ([arg], _type, rows) => valuesToText(arg!.column.full(), types.ipv6, rows),
	},
	{
		name: "ipv4_to_ipv6",
		arity: 1,
		injective: true,
		returnType([arg]) {
			if (arg!.type.id === "ipv4") return types.ipv6;
			if (arg!.type.id === "uint32") return new FixedStringType(16);
			throw illegal(arg!.type, "ipv4_to_ipv6");
		},
		execute([arg], _type, rows) {
			const { data } = arg!.column.full() as ColumnVector;
			const chars = new Uint8Array(rows * 16);
			for (let row = 0; row < rows; row++) {
				const address = data[row] as number;
				chars.set([255, 255, address >>> 24, address >>> 16, address >>> 8, address], row * 16 + 10);
			}
			return new ColumnFixedString(16, chars);
		},
	},
	{
		name: "cut_ipv6",
		arity: 3,
		constantArguments: [1, 2],
		dynamicResult: types.string,
		returnType([address, forIpv6, forIpv4]) {
			if (!isIpv6Bytes(address!.type)) throw illegal(address!.type, "cut_ipv6", "argument 1", "FixedString(16)");
			if (forIpv6!.type.id !== "uint8") throw illegal(forIpv6!.type, "cut_ipv6", "argument 2");
			if (forIpv4!.type.id !== "uint8") throw illegal(forIpv4!.type, "cut_ipv6", "argument 3");
			return types.string;
		},
		execute([address, forIpv6, forIpv4], _type, rows) {
			const [zeros, zerosOfMapped] = [forIpv6!, forIpv4!].map(({ column, type }, i) => {
				const count = column.get(0) as number;
				if (count > 16) {
					throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal value for argument ${i + 2} ${type.name} of function cut_ipv6`);
				}
				return count;
			}) as [number, number];
			const chars = (address!.column.full() as ColumnFixedString).chars.slice(0, rows * 16);
			for (let at = 0; at < chars.length; at += 16) {
				const end = at + 16;
				chars.fill(0, end - (isMapped(chars, at) ? zerosOfMapped : zeros), end);
			}
			return valuesToText(new ColumnFixedString(16, chars), types.ipv6, rows);
		},
	},
);

/** True for ipv4 addresses inside of ipv6. */
function isMapped(chars: Uint8Array, at: number): boolean {
	for (let i = 0; i < 10; i++) if (chars[at + i] !== 0) return false;
	return chars[at + 10] === 255 && chars[at + 11] === 255;
}

type ReadAddress = (input: ByteReader) => boolean;
const scratch = new Uint8Array(16);
const isIpv4: ReadAddress = (input) => readIpv4(input) !== undefined;
const isIpv6: ReadAddress = (input) => {
	const { position } = input;
	if (isIpv4(input) && input.atEnd) return false;
	input.position = position;
	return readIpv6(input, scratch);
};

/** Tells for each text whether it is an address. Texts end at a zero byte, as in C. */
function isAddress(name: string, read: ReadAddress, dynamicResult?: DataType): FunctionDefinition {
	return {
		name,
		arity: 1,
		...(dynamicResult && { dynamicResult }),
		returnType([arg]) {
			if (arg!.type.id === "string") return types.uint8;
			throw illegal(arg!.type, name);
		},
		execute([arg], _type, rows) {
			const { chars, offsets } = textsOf(arg!.column.full());
			const result = new Uint8Array(rows);
			const input = new ByteReader(chars);
			for (let row = 0; row < rows; row++) {
				const zero = chars.subarray(offsets[row], offsets[row + 1]).indexOf(0);
				input.position = offsets[row]!;
				input.end = zero < 0 ? offsets[row + 1]! : offsets[row]! + zero;
				result[row] = read(input) && input.atEnd ? 1 : 0;
			}
			return new ColumnVector("u8", result);
		},
	};
}

const prefixType = (name: string, type: DataType) => {
	if (type.id !== "uint8") throw illegal(type, name, "second argument", "UInt8");
};

register(
	isAddress("is_ipv4_string", isIpv4),
	isAddress("is_ipv6_string", isIpv6, types.uint8),
	{
		name: "ipv4_cidr_to_range",
		arity: 2,
		returnType([address, prefix]) {
			const name = "ipv4_cidr_to_range";
			if (!ipv4Numbers.has(address!.type.id)) {
				throw illegal(address!.type, name, "first argument", "ipv4 or uint8 or uint16 or uint32");
			}
			prefixType(name, prefix!.type);
			return new TupleType([types.ipv4, types.ipv4]);
		},
		execute([address, prefix], _type, rows) {
			const addresses = toUint32(address!.column).data as Uint32Array;
			const lower = new Uint32Array(rows);
			const upper = new Uint32Array(rows);
			for (let row = 0; row < rows; row++) {
				const rest = ipv4Rest(prefix!.column.get(row) as number);
				lower[row] = addresses[row]! & ~rest;
				upper[row] = addresses[row]! | rest;
			}
			return new ColumnTuple([new ColumnVector("u32", lower), new ColumnVector("u32", upper)], rows);
		},
	},
	{
		name: "ipv6_cidr_to_range",
		arity: 2,
		returnType([address, prefix]) {
			const name = "ipv6_cidr_to_range";
			if (!isIpv6Bytes(address!.type)) throw illegal(address!.type, name, "first argument", "IPv6 or FixedString(16)");
			prefixType(name, prefix!.type);
			return new TupleType([types.ipv6, types.ipv6]);
		},
		execute([address, prefix], _type, rows) {
			const { chars } = address!.column.full() as ColumnFixedString;
			const lower = new Uint8Array(rows * 16);
			const upper = new Uint8Array(rows * 16);
			for (let row = 0; row < rows; row++) {
				const bits = prefix!.column.get(row) as number;
				for (let i = 0; i < 16; i++) {
					const at = row * 16 + i;
					const rest = byteRest(bits, i);
					lower[at] = chars[at]! & ~rest;
					upper[at] = chars[at]! | rest;
				}
			}
			return new ColumnTuple([new ColumnFixedString(16, lower), new ColumnFixedString(16, upper)], rows);
		},
	},
);

/** The bits of an ipv4 address that do not belong to the network. */
const ipv4Rest = (prefix: number) => (prefix >= 32 ? 0 : prefix === 0 ? 0xffffffff : 0xffffffff >>> prefix);
/** The same for one byte of an ipv6 address. */
const byteRest = (prefix: number, index: number) => 0xff >>> Math.min(Math.max(prefix - index * 8, 0), 8);

/** An address of either kind: a number, or 16 bytes. */
type Address = number | Uint8Array;

function parseAddress(text: string): Address {
	const bytes = stringToBytes(text);
	const input = new ByteReader(bytes);
	const short = readIpv4(input);
	if (short !== undefined && input.atEnd) return short;
	input.position = 0;
	const long = new Uint8Array(16);
	if (readIpv6(input, long) && input.atEnd) return long;
	throw new DbError("CANNOT_PARSE_TEXT", `Neither ipv4 nor ipv6 address: ${text}`);
}

interface Network {
	readonly address: Address;
	readonly prefix: number;
}

function parseNetwork(text: string): Network {
	const slash = text.indexOf("/");
	if (slash === 0) throw new DbError("CANNOT_PARSE_TEXT", `Error parsing IP address with prefix: ${text}`);
	if (slash < 0) throw new DbError("CANNOT_PARSE_TEXT", `The text does not contain '/': ${text}`);
	const address = parseAddress(text.slice(0, slash));
	const digits = text.slice(slash + 1);
	const prefix = Number(digits);
	if (!/^\d+$/.test(digits) || prefix > (typeof address === "number" ? 32 : 128)) {
		throw new DbError("CANNOT_PARSE_TEXT", `The CIDR has a malformed prefix bits: ${text}`);
	}
	return { address, prefix };
}

function isInNetwork(address: Address, { address: network, prefix }: Network): boolean {
	if (typeof address === "number") return typeof network === "number" && ((address ^ network) & ~ipv4Rest(prefix)) === 0;
	return typeof network !== "number" && address.every((byte, i) => ((byte ^ network[i]!) & ~byteRest(prefix, i)) === 0);
}

/** Digits of a hardware address and where they are in a text like `01:23:45:67:89:AB`. */
function macDigits(name: string, least: number, count: number): FunctionDefinition {
	return {
		name,
		arity: 1,
		dynamicResult: types.uint64,
		returnType([arg]) {
			if (arg!.type.id === "string") return types.uint64;
			throw illegal(arg!.type, name);
		},
		execute([arg], _type, rows) {
			const { chars, offsets } = textsOf(arg!.column.full());
			const words = new Int32Array(rows * 2);
			for (let row = 0; row < rows; row++) {
				const start = offsets[row]!;
				const length = offsets[row + 1]! - start;
				if (length < least || length > 17) continue;
				for (let i = 0; i < count; i++) {
					// Characters that are no digits have eight bits, some of which run into the digit before.
					const digit = hexValues[chars[start + i + (i >> 1)]!]!;
					const shift = 4 * (count - 1 - i);
					if (shift < 32) words[2 * row] = words[2 * row]! | (digit << shift);
					if (shift >= 32) words[2 * row + 1] = words[2 * row + 1]! | (digit << (shift - 32));
					else if (shift > 24) words[2 * row + 1] = words[2 * row + 1]! | (digit >>> (32 - shift));
				}
			}
			return new ColumnVector("u64", new BigUint64Array(words.buffer));
		},
	};
}

register(
	{
		name: "is_ip_address_in_range",
		arity: 2,
		ownNulls: true,
		returnType(args) {
			if (args.every(({ type }) => type.id === "string")) return types.bool;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "The arguments of function is_ip_address_in_range must be string");
		},
		execute(args, _type, rows) {
			const [address, network] = args.map((arg) => arg.column) as [Column, Column];
			const result = new Uint8Array(rows);
			const oneNetwork = network.isConst && rows > 0 ? parseNetwork(network.get(0) as string) : undefined;
			const oneAddress = address.isConst && rows > 0 ? parseAddress(address.get(0) as string) : undefined;
			for (let row = 0; row < rows; row++) {
				const from = oneAddress ?? parseAddress(address.get(row) as string);
				result[row] = isInNetwork(from, oneNetwork ?? parseNetwork(network.get(row) as string)) ? 1 : 0;
			}
			return new ColumnVector("u8", result);
		},
	},
	{
		name: "mac_num_to_string",
		arity: 1,
		injective: true,
		dynamicResult: types.string,
		returnType([arg]) {
			if (arg!.type.id === "uint64") return types.string;
			throw illegal(arg!.type, "mac_num_to_string", "argument", "uint64");
		},
		execute([arg], type, rows) {
			const { data } = dataOf(arg!.column.full()) as ColumnVector;
			const bytes = new Uint8Array(data.buffer, data.byteOffset, rows * 8);
			const builder = type.builder(rows);
			for (let at = 0; at < bytes.length; at += 8) {
				const hex = Array.from(bytes.subarray(at, at + 6), (byte) => byte.toString(16).padStart(2, "0"));
				builder.append(hex.reverse().join(":").toUpperCase());
			}
			return builder.finish();
		},
	},
	macDigits("mac_string_to_num", 17, 12),
	macDigits("mac_string_to_oui", 8, 6),
	{
		name: "reverse_dns_query",
		arity: 1,
		deterministic: false,
		ownConstants: true,
		returnType: () => strings,
		execute([arg], type, rows, { services }) {
			const lookUp = services?.server?.namesOfAddress;
			if (!lookUp) {
				throw new DbError(
					"FUNCTION_NOT_ALLOWED",
					"Function reverse_dns_query is not allowed because allow_reverse_dns_query_function is not set",
				);
			}
			if (rows === 0) return type.createColumn();
			if (arg!.type.id !== "string") {
				throw new DbError("BAD_ARGUMENTS", "Function reverse_dns_query requires the input column to be of type String");
			}
			return type.constant([...lookUp(arg!.column.get(0) as string)], rows);
		},
	},
);
