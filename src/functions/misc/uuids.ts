import { type Column, ColumnFixedString, ColumnWide } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, FixedStringType, types } from "../../types/index.ts";
import { checkArguments } from "../arguments.ts";
import { dataOf, register } from "../core/define.ts";
import type { Argument, ArgumentInfo, FunctionDefinition } from "../function.ts";
import { textsOf, wrongCount } from "../text/texts.ts";

/** Making, reading and writing of identifiers. A uuid column has two words for each row, the first half of the text in the first word. */

/** Random bytes; the generator of the platform gives at most 64 KB at once. */
function randomBytes(count: number): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(count);
	for (let start = 0; start < count; start += 65536) crypto.getRandomValues(bytes.subarray(start, start + 65536));
	return bytes;
}

/** Halves of 32 bits: the low one of the first word, its high one, and the same of the second word. */
function randomUuids(rows: number, change: (halves: Uint32Array, at: number) => void): Column {
	const bytes = randomBytes(rows * 16);
	const halves = new Uint32Array(bytes.buffer);
	for (let at = 0; at < halves.length; at += 4) change(halves, at);
	return new ColumnWide("u128", new BigUint64Array(bytes.buffer));
}

function setVersion4(halves: Uint32Array, at: number): void {
	halves[at] = (halves[at]! & 0xffff0fff) | 0x4000;
	halves[at + 3] = (halves[at + 3]! & 0x3fffffff) | 0x80000000;
}

function setTime(halves: Uint32Array, at: number, milliseconds: number, low16: number): void {
	halves[at] = ((milliseconds % 65536) << 16) | 0x7000 | low16;
	halves[at + 1] = Math.floor(milliseconds / 65536);
	halves[at + 3] = (halves[at + 3]! & 0x3fffffff) | 0x80000000;
}

/** Numbers uuids that were made in the same millisecond, with a counter of 42 bits that starts at a random place. */
class UuidCounter {
	#time = 0;
	/** The upper 12 and the lower 30 bits. */
	#high = 0;
	#low = 0;

	next(halves: Uint32Array, at: number, now: number): void {
		// A clock that went back a little keeps the old time.
		if (this.#time === now || (this.#time > now && this.#time < now + 10000)) {
			this.#low = (this.#low + 1) & 0x3fffffff;
			if (this.#low === 0) this.#high++;
			if (this.#high <= 0xfff) {
				halves[at + 3] = this.#low;
				setTime(halves, at, this.#time, this.#high);
				return;
			}
			this.#time++;
		} else this.#time = now;
		this.#high = halves[at]! & 0xfff;
		this.#low = halves[at + 3]! & 0x3fffffff;
		setTime(halves, at, this.#time, this.#high);
	}
}

const random = { ownNulls: true, deterministic: false, deterministicInQuery: false } as const;

/** The argument has no meaning; it keeps two calls apart. */
const uuidType = (name: string, args: readonly ArgumentInfo[]) => {
	checkArguments(name, args, [], [{ name: "expr", expected: "Arbitrary Expression" }]);
	return types.uuid;
};

function uuidVersion7(name: string, aliases: readonly string[], counter: UuidCounter | undefined): FunctionDefinition {
	return {
		name,
		aliases,
		...random,
		returnType: (args) => uuidType(name, args),
		execute(_args, _type, rows) {
			const now = Date.now();
			return randomUuids(rows, (halves, at) => {
				if (counter) counter.next(halves, at, now);
				else setTime(halves, at, now, halves[at]! & 0xfff);
			});
		},
	};
}

const counter = new UuidCounter();

register(
	{
		name: "uuid",
		aliases: ["generate_uuidv4"],
		...random,
		returnType: (args) => uuidType("uuid", args),
		execute: (_args, _type, rows) => randomUuids(rows, setVersion4),
	},
	uuidVersion7("generate_uuidv7", ["uuid7"], counter),
	uuidVersion7("generate_uuidv7_thread_monotonic", [], counter),
	uuidVersion7("generate_uuidv7_non_monotonic", [], undefined),
);

const ulidDigits = new TextEncoder().encode("0123456789ABCDEFGHJKMNPQRSTVWXYZ");
const ulidWidth = 26;

/** Ten digits of 5 bits for the time, and 16 for a random number that goes up by one within a millisecond. */
const generateUlid: FunctionDefinition = {
	name: "generate_ulid",
	deterministic: false,
	deterministicInQuery: false,
	returnType(args) {
		if (args.length > 1) throw wrongCount("generate_ulid", args.length, "0 or 1.");
		return new FixedStringType(ulidWidth);
	},
	execute(_args, _type, rows) {
		const chars = new Uint8Array(rows * ulidWidth);
		const digits = new Uint8Array(ulidWidth);
		let time = -1;
		for (let row = 0; row < rows; row++) {
			const now = row % 1024 === 0 ? Date.now() : time;
			if (now > time) {
				time = now;
				for (let i = 9, rest = time; i >= 0; i--, rest = Math.floor(rest / 32)) digits[i] = rest % 32;
				digits.set(
					randomBytes(16).map((byte) => byte & 31),
					10,
				);
			} else {
				let i = ulidWidth - 1;
				while (i >= 10 && digits[i] === 31) digits[i--] = 0;
				if (i >= 10) digits[i]!++;
			}
			for (let i = 0; i < ulidWidth; i++) chars[row * ulidWidth + i] = ulidDigits[digits[i]!]!;
		}
		return new ColumnFixedString(ulidWidth, chars);
	},
};

/** Where the bytes of the text go: Microsoft writes the first three groups with their last byte first. */
const byteOrders: Record<number, readonly number[]> = {
	1: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
	2: [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15],
};
/** Where the digits of each byte are in the text. */
const digitPlaces = [0, 2, 4, 6, 9, 11, 14, 16, 19, 21, 24, 26, 28, 30, 32, 34];
const textWidth = 36;

function byteOrder(variant: Argument | undefined): readonly number[] {
	if (!variant) return byteOrders[1]!;
	const number = Number(variant.column.get(0));
	const order = byteOrders[number];
	if (!order) throw new DbError("ARGUMENT_OUT_OF_BOUND", `Expected UUID variant, got ${number}`);
	return order;
}

function checkVariant(name: string, args: readonly ArgumentInfo[]): void {
	const variant = args[1];
	if (!variant) return;
	if (variant.type.id !== "int8" && variant.type.id !== "uint8") {
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`Illegal type ${variant.type.name} of second argument of function ${name}, expected Int8 or UInt8 type`,
		);
	}
	// Proton looks at the first row of an empty column here.
	if (!variant.constant) throw new DbError("ARGUMENT_OUT_OF_BOUND", "Expected UUID variant, got 0");
}

const isFixed = (type: DataType, width: number) => type instanceof FixedStringType && type.width === width;

const hexDigits = new TextEncoder().encode("0123456789abcdef");
/** What a character stands for; 255 if it is no digit. */
export const hexValues: Uint8Array = new Uint8Array(256).fill(255);
for (let i = 0; i < 16; i++) {
	const digit = i.toString(16);
	hexValues[digit.charCodeAt(0)] = i;
	hexValues[digit.toUpperCase().charCodeAt(0)] = i;
}

const uuidNumToString: FunctionDefinition = {
	name: "uuid_num_to_string",
	injective: true,
	dynamicResult: types.string,
	returnType(args) {
		const name = "uuid_num_to_string";
		if (args.length < 1 || args.length > 2) throw wrongCount(name, args.length, "1 or 2");
		const [{ type }] = args as [ArgumentInfo];
		if (!isFixed(type, 16)) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of argument of function ${name}, expected fixed_string(16)`);
		}
		checkVariant(name, args);
		return types.string;
	},
	execute([value, variant], type, rows) {
		const order = byteOrder(variant);
		const { chars } = value!.column.full() as ColumnFixedString;
		const text = new Uint8Array(rows * textWidth).fill(0x2d);
		for (let row = 0; row < rows; row++) {
			for (let i = 0; i < 16; i++) {
				const byte = chars[row * 16 + order[i]!]!;
				const at = row * textWidth + digitPlaces[i]!;
				text[at] = hexDigits[byte >> 4]!;
				text[at + 1] = hexDigits[byte & 15]!;
			}
		}
		const builder = type.builder(rows) as unknown as {
			appendBytes(source: Uint8Array, start: number, end: number): void;
			finish(): Column;
		};
		for (let at = 0; at < text.length; at += textWidth) builder.appendBytes(text, at, at + textWidth);
		return builder.finish();
	},
};

const uuidStringToNum: FunctionDefinition = {
	name: "uuid_string_to_num",
	injective: true,
	returnType(args) {
		const name = "uuid_string_to_num";
		if (args.length < 1 || args.length > 2) throw wrongCount(name, args.length, "1 or 2");
		const [{ type }] = args as [ArgumentInfo];
		if (type.id !== "string" && !isFixed(type, textWidth)) {
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Illegal type ${type.name} of first argument of function ${name}, expected fixed_string(36)`,
			);
		}
		checkVariant(name, args);
		return new FixedStringType(16);
	},
	execute([text, variant], _type, rows) {
		const order = byteOrder(variant);
		const { chars, offsets, step } = textsOf(text!.column);
		const result = new Uint8Array(rows * 16);
		for (let row = 0; row < rows; row++) {
			const start = offsets[row * step]!;
			if (offsets[row * step + 1]! - start !== textWidth) continue;
			for (let i = 0; i < 16; i++) {
				const at = start + digitPlaces[i]!;
				// Characters that are no digits give odd values, not errors.
				result[row * 16 + order[i]!] = hexValues[chars[at]!]! * 16 + hexValues[chars[at + 1]!]!;
			}
		}
		return new ColumnFixedString(16, result);
	},
};

const uuidToNum: FunctionDefinition = {
	name: "uuid_to_num",
	anyCase: false,
	constantArguments: [1],
	injective: true,
	returnType(args) {
		const name = "uuid_to_num";
		if (args.length < 1 || args.length > 2) throw wrongCount(name, args.length, "1 or 2");
		const [{ type }] = args as [ArgumentInfo];
		if (type.id !== "uuid") {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of first argument of function ${name}, expected UUID`);
		}
		if (args[1]?.constant || !args[1]) checkVariant(name, args);
		return new FixedStringType(16);
	},
	execute([value, variant], _type, rows) {
		const order = byteOrder(variant);
		const { data } = dataOf(value!.column.full()) as ColumnWide;
		const bytes = new Uint8Array(data.buffer, data.byteOffset, rows * 16);
		const result = new Uint8Array(rows * 16);
		// The bytes of both words come last one first.
		for (let row = 0; row < rows; row++) for (let i = 0; i < 16; i++) result[row * 16 + order[i]!] = bytes[row * 16 + (i ^ 7)]!;
		return new ColumnFixedString(16, result);
	},
};

register(generateUlid, uuidNumToString, uuidStringToNum, uuidToNum);
