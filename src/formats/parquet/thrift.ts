import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";

/**
 * The compact protocol of Thrift, in which Parquet writes its metadata. Structs are described by tables of their fields, from which
 * the types of the objects follow. Integers are JavaScript numbers, which is enough for sizes and places in files.
 */

type Scalar = "bool" | "i8" | "i16" | "i32" | "i64" | "double" | "text" | "binary";
/** Reading fails if a field with `isRequired` is not there. */
export type Fields = { readonly [name: string]: readonly [id: number, kind: Kind, isRequired?: true] };
export type Kind = Scalar | { readonly list: Kind } | { readonly struct: Fields };

type ValueOf<K> = K extends "bool"
	? boolean
	: K extends "text"
		? string
		: K extends "binary"
			? Uint8Array
			: K extends Scalar
				? number
				: K extends { readonly list: infer E }
					? ValueOf<E>[]
					: K extends { readonly struct: infer F }
						? Struct<F>
						: never;

/** The object that a table of fields describes. Any field may be left out. */
export type Struct<F> = { -readonly [N in keyof F]?: F[N] extends readonly [number, infer K, ...unknown[]] ? ValueOf<K> : never };

const TRUE = 1;
const FALSE = 2;
const wireTypes: Readonly<Record<Scalar, number>> = { bool: TRUE, i8: 3, i16: 4, i32: 5, i64: 6, double: 7, text: 8, binary: 8 };
const LIST = 9;
const SET = 10;
const MAP = 11;
const STRUCT = 12;

const wireTypeOf = (kind: Kind): number => (typeof kind === "string" ? wireTypes[kind] : "list" in kind ? LIST : STRUCT);

export class ThriftError extends Error {}

interface Layout {
	/** Names and kinds by the number of the field. */
	readonly byNumber: Map<number, readonly [name: string, kind: Kind]>;
	readonly required: readonly string[];
}

const layouts = new WeakMap<Fields, Layout>();

function layoutOf(fields: Fields): Layout {
	let found = layouts.get(fields);
	if (!found) {
		const all = Object.entries(fields);
		found = {
			byNumber: new Map(all.map(([name, [id, kind]]) => [id, [name, kind]])),
			required: all.filter(([, [, , isRequired]]) => isRequired).map(([name]) => name),
		};
		layouts.set(fields, found);
	}
	return found;
}

function readZigzag(input: ByteReader): number {
	const value = input.varUInt();
	return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
}

const unknownType = (wire: number): ThriftError => new ThriftError(`don't know what type: ${String.fromCharCode(wire)}`);

function skip(input: ByteReader, wire: number, depth: number): void {
	if (depth > 64) throw new ThriftError("TProtocolException: Exceeded size limit");
	switch (wire) {
		case TRUE:
		case FALSE:
			return;
		case 3:
			input.u8();
			return;
		case 4:
		case 5:
		case 6:
			input.varUInt();
			return;
		case 7:
			input.take(8);
			return;
		case 8:
			input.take(input.varUInt());
			return;
		case LIST:
		case SET: {
			const [size, element] = readListHead(input);
			for (let i = 0; i < size; i++) {
				if (element === TRUE || element === FALSE) input.u8();
				else skip(input, element, depth + 1);
			}
			return;
		}
		case MAP: {
			const size = input.varUInt();
			if (size === 0) return;
			const kinds = input.u8();
			for (let i = 0; i < size; i++) {
				skip(input, kinds >> 4, depth + 1);
				skip(input, kinds & 15, depth + 1);
			}
			return;
		}
		case STRUCT:
			for (;;) {
				const head = input.u8();
				if (head === 0) return;
				if (head >> 4 === 0) input.varUInt();
				skip(input, head & 15, depth + 1);
			}
		default:
			throw unknownType(wire);
	}
}

function readListHead(input: ByteReader): [size: number, element: number] {
	const head = input.u8();
	const size = head >> 4 === 15 ? input.varUInt() : head >> 4;
	if ((head & 15) > STRUCT) throw unknownType(head & 15);
	return [size, head & 15];
}

function readValue(input: ByteReader, kind: Kind, wire: number): unknown {
	if (typeof kind !== "string") {
		if ("struct" in kind) return readStruct(input, kind.struct);
		const [size, element] = readListHead(input);
		if (size > input.remaining) throw new ThriftError("TProtocolException: Exceeded size limit");
		const values: unknown[] = new Array(size);
		for (let i = 0; i < size; i++) values[i] = kind.list === "bool" ? input.u8() === TRUE : readValue(input, kind.list, element);
		return values;
	}
	switch (kind) {
		case "bool":
			return wire === TRUE;
		case "i8":
			return (input.u8() << 24) >> 24;
		case "double":
			return input.f64();
		case "text":
			return input.string();
		case "binary":
			return input.take(input.varUInt());
		default:
			return readZigzag(input);
	}
}

function readStruct<F extends Fields>(input: ByteReader, fields: F): Struct<F> {
	const { byNumber: known, required } = layoutOf(fields);
	const result: Record<string, unknown> = {};
	let id = 0;
	for (;;) {
		const head = input.u8();
		const wire = head & 15;
		if (wire === 0) {
			for (const name of required) if (result[name] === undefined) throw new ThriftError("TProtocolException: Invalid data");
			return result as Struct<F>;
		}
		id = head >> 4 === 0 ? readZigzag(input) : id + (head >> 4);
		const field = known.get(id);
		if (field && (wireTypeOf(field[1]) === wire || (field[1] === "bool" && wire === FALSE)))
			result[field[0]] = readValue(input, field[1], wire);
		else skip(input, wire, 0);
	}
}

/** Reads a struct. Throws a {@link ThriftError} if something is wrong with it. */
export function readThrift<F extends Fields>(input: ByteReader, fields: F): Struct<F> {
	try {
		return readStruct(input, fields);
	} catch (error) {
		if (error instanceof DbError) throw new ThriftError("No more data to read.");
		throw error;
	}
}

function writeZigzag(output: ByteWriter, value: number): void {
	output.varUInt(value >= 0 ? value * 2 : -value * 2 - 1);
}

function writeValue(output: ByteWriter, kind: Kind, value: unknown): void {
	if (typeof kind !== "string") {
		if ("struct" in kind) {
			writeStruct(output, kind.struct, value as Struct<Fields>);
			return;
		}
		const values = value as readonly unknown[];
		const element = wireTypeOf(kind.list);
		if (values.length < 15) output.u8((values.length << 4) | element);
		else {
			output.u8(0xf0 | element);
			output.varUInt(values.length);
		}
		for (const one of values) writeValue(output, kind.list, one);
		return;
	}
	switch (kind) {
		case "bool":
			output.u8(value ? TRUE : FALSE);
			break;
		case "i8":
			output.u8(value as number);
			break;
		case "double":
			output.f64(value as number);
			break;
		case "text":
			output.string(value as string);
			break;
		case "binary":
			output.varUInt((value as Uint8Array).length);
			output.append(value as Uint8Array);
			break;
		default:
			writeZigzag(output, value as number);
	}
}

/** Writes the fields that are there, in the order of their numbers. */
export function writeStruct<F extends Fields>(output: ByteWriter, fields: F, struct: Struct<F>): void {
	let last = 0;
	for (const [id, [name, kind]] of layoutOf(fields).byNumber) {
		const value = (struct as Record<string, unknown>)[name];
		if (value === undefined) continue;
		const wire = kind === "bool" ? (value ? TRUE : FALSE) : wireTypeOf(kind);
		if (id - last <= 15) output.u8(((id - last) << 4) | wire);
		else {
			output.u8(wire);
			writeZigzag(output, id);
		}
		last = id;
		if (kind !== "bool") writeValue(output, kind, value);
	}
	output.u8(0);
}
