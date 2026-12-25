import type { ByteString } from "../../common/bstr.ts";

/**
 * Reads and writes the messages of FlatBuffers, in which Arrow describes its data. Tables are described by data, so that whole messages are
 * checked and turned into objects in one go. Written tables have the bytes that the library of Google gives.
 */

type ScalarKind = "bool" | "i8" | "i16" | "i32" | "i64";

const scalarSizes: Readonly<Record<ScalarKind, number>> = { bool: 1, i8: 1, i16: 2, i32: 4, i64: 8 };

type StructField = readonly [name: string, kind: ScalarKind];

/** What a field of a table is. */
export type FieldKind =
	| ScalarKind
	| "string"
	/** A table. */
	| { readonly table: () => TableDescription }
	/** A vector of tables. */
	| { readonly tables: () => TableDescription }
	/** A vector of structs, whose fields stand one behind the other. */
	| { readonly structs: readonly StructField[] }
	/** A vector of numbers. */
	| { readonly numbers: ScalarKind }
	/** One of several tables. Takes two places: the first is the number of the table, which is the field before. */
	| { readonly union: readonly (() => TableDescription)[] };

export interface FieldDescription {
	readonly name: string;
	readonly kind: FieldKind;
	readonly fallback?: number;
}

/** The fields of a table in the order of their numbers. */
export type TableDescription = readonly FieldDescription[];

export const table = (fields: Readonly<Record<string, FieldKind | readonly [kind: FieldKind, fallback: number]>>): TableDescription =>
	Object.entries(fields).map(([name, field]) =>
		Array.isArray(field) ? { name, kind: field[0], fallback: field[1] } : { name, kind: field as FieldKind },
	);

/** A message that is not what it should be. */
export class BadMessage extends Error {}

const failed = (): never => {
	throw new BadMessage("the message is broken");
};

/** Fields that are not there have their default value, or are undefined if they are not numbers. */
// biome-ignore lint/suspicious/noExplicitAny: the description says what the fields are
export type Table = Record<string, any>;

const MOST_DEPTH = 128;

export class FlatReader {
	readonly #bytes: Uint8Array;
	readonly #view: DataView;

	constructor(bytes: Uint8Array) {
		this.#bytes = bytes;
		this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
	}

	/** Reads the table that a message is. */
	root(description: TableDescription): Table {
		return this.#table(this.#offset(0), description, 0);
	}

	#check(at: number, size: number, alignment: number): number {
		if (at < 0 || at % alignment !== 0 || at + size > this.#bytes.length) failed();
		return at;
	}

	/** Where the thing is to which a place points. */
	#offset(at: number): number {
		this.#check(at, 4, 4);
		const distance = this.#view.getUint32(at, true);
		if (distance === 0) failed();
		return this.#check(at + distance, 1, 1);
	}

	#scalar(at: number, kind: ScalarKind): number {
		this.#check(at, scalarSizes[kind], scalarSizes[kind]);
		const view = this.#view;
		switch (kind) {
			case "bool":
				return view.getUint8(at) === 0 ? 0 : 1;
			case "i8":
				return view.getInt8(at);
			case "i16":
				return view.getInt16(at, true);
			case "i32":
				return view.getInt32(at, true);
			default:
				return Number(view.getBigInt64(at, true));
		}
	}

	/** Checks the size of a vector and gives where its elements start. */
	#vector(at: number, elementSize: number): { start: number; count: number } {
		this.#check(at, 4, 4);
		const count = this.#view.getUint32(at, true);
		this.#check(at + 4, count * elementSize, 1);
		return { start: at + 4, count };
	}

	#table(at: number, description: TableDescription, depth: number): Table {
		if (depth > MOST_DEPTH) failed();
		this.#check(at, 4, 4);
		const places = at - this.#view.getInt32(at, true);
		this.#check(places, 4, 2);
		const size = this.#view.getUint16(places, true);
		if (size % 2 !== 0) failed();
		this.#check(places, size, 2);
		const found: Table = {};
		let place = 4;
		for (const { name, kind, fallback = 0 } of description) {
			const read = (): number => {
				const distance = place < size ? this.#view.getUint16(places + place, true) : 0;
				place += 2;
				return distance === 0 ? -1 : at + distance;
			};
			if (typeof kind === "object" && "union" in kind) {
				const which = read();
				const number = which < 0 ? 0 : this.#scalar(which, "i8") & 255;
				const where = read();
				found[`${name}Kind`] = number;
				const target = kind.union[number - 1];
				if (where >= 0 && target) found[name] = this.#table(this.#offset(where), target(), depth + 1);
				continue;
			}
			const where = read();
			if (typeof kind === "string" && kind !== "string") found[name] = where < 0 ? fallback : this.#scalar(where, kind);
			else if (where >= 0) found[name] = this.#part(this.#offset(where), kind, depth);
		}
		return found;
	}

	#part(at: number, kind: Exclude<FieldKind, ScalarKind>, depth: number): unknown {
		if (kind === "string") {
			const { start, count } = this.#vector(at, 1);
			if (this.#bytes[start + count] !== 0) failed();
			let text = "";
			for (let i = start; i < start + count; i++) text += String.fromCharCode(this.#bytes[i]!);
			return text as ByteString;
		}
		if ("table" in kind) return this.#table(at, kind.table(), depth + 1);
		if ("tables" in kind) {
			const { start, count } = this.#vector(at, 4);
			return Array.from({ length: count }, (_, i) => this.#table(this.#offset(start + 4 * i), kind.tables(), depth + 1));
		}
		if ("numbers" in kind) {
			const size = scalarSizes[kind.numbers];
			const { start, count } = this.#vector(at, size);
			return Array.from({ length: count }, (_, i) => this.#scalar(start + size * i, kind.numbers));
		}
		if ("structs" in kind) {
			const { size, places } = layoutOf(kind.structs);
			const { start, count } = this.#vector(at, size);
			return Array.from({ length: count }, (_, i) => {
				const struct: Record<string, number> = {};
				for (const { name, kind: scalar, at: place } of places) struct[name] = this.#scalar(start + size * i + place, scalar);
				return struct;
			});
		}
		return failed();
	}
}

interface StructLayout {
	readonly size: number;
	readonly alignment: number;
	readonly places: readonly { readonly name: string; readonly kind: ScalarKind; readonly at: number }[];
}

const layouts = new WeakMap<readonly StructField[], StructLayout>();

/** Where the fields of a struct are: each at a multiple of its size. */
function layoutOf(fields: readonly StructField[]): StructLayout {
	let layout = layouts.get(fields);
	if (!layout) {
		let end = 0;
		let alignment = 1;
		const places = fields.map(([name, kind]) => {
			const size = scalarSizes[kind];
			alignment = Math.max(alignment, size);
			const at = Math.ceil(end / size) * size;
			end = at + size;
			return { name, kind, at };
		});
		layout = { size: Math.ceil(end / alignment) * alignment, alignment, places };
		layouts.set(fields, layout);
	}
	return layout;
}

/** A thing that is written already, as its distance to the end of the message. */
export type Written = number & { readonly written: true };

/** Writes a message from its end to its start: parts have to be written before what points to them. */
export class FlatWriter {
	#bytes = new Uint8Array(1024);
	#view = new DataView(this.#bytes.buffer);
	#size = 0;
	#alignment = 1;
	/** Tables with the same layout share the places of their fields. */
	#layouts: number[] = [];

	#reserve(count: number): void {
		const { length } = this.#bytes;
		if (this.#size + count <= length) return;
		const grown = new Uint8Array(Math.max(length * 2, this.#size + count));
		grown.set(this.#bytes.subarray(length - this.#size), grown.length - this.#size);
		this.#bytes = grown;
		this.#view = new DataView(grown.buffer);
	}

	/** Makes room and gives its start. */
	#grow(count: number): number {
		this.#reserve(count);
		this.#size += count;
		return this.#bytes.length - this.#size;
	}

	/** Adds zeros, so that things of `size` bytes in front of `ahead` more bytes start at a multiple of their size. */
	#align(size: number, ahead = 0): void {
		this.#alignment = Math.max(this.#alignment, size);
		const padding = -(this.#size + ahead) & (size - 1);
		const at = this.#grow(padding);
		this.#bytes.fill(0, at, at + padding);
	}

	#scalar(kind: ScalarKind, value: number): void {
		const size = scalarSizes[kind];
		this.#align(size);
		this.#put(this.#grow(size), kind, value);
	}

	#put(at: number, kind: ScalarKind, value: number): void {
		if (kind === "i64") this.#view.setBigInt64(at, BigInt(value), true);
		else if (kind === "i32") this.#view.setInt32(at, value, true);
		else if (kind === "i16") this.#view.setInt16(at, value, true);
		else this.#view.setInt8(at, value);
	}

	#pointer(target: Written): void {
		this.#align(4);
		this.#scalar("i32", this.#size - target + 4);
	}

	string(text: ByteString): Written {
		const { length } = text;
		this.#align(4, length + 1);
		const at = this.#grow(length + 1);
		for (let i = 0; i < length; i++) this.#bytes[at + i] = text.charCodeAt(i);
		this.#bytes[at + length] = 0;
		this.#scalar("i32", length);
		return this.#size as Written;
	}

	tables(tables: readonly Written[]): Written {
		this.#align(4, tables.length * 4);
		for (let i = tables.length; i > 0; ) this.#pointer(tables[--i]!);
		this.#scalar("i32", tables.length);
		return this.#size as Written;
	}

	/** Each struct has the numbers of its fields. */
	structs(fields: readonly StructField[], structs: readonly (readonly number[])[]): Written {
		const { size, alignment, places } = layoutOf(fields);
		this.#align(4, structs.length * size);
		if (structs.length > 0) this.#align(alignment, structs.length * size);
		const start = this.#grow(structs.length * size);
		this.#bytes.fill(0, start, start + structs.length * size);
		for (const [i, struct] of structs.entries()) {
			for (const [k, { kind, at }] of places.entries()) this.#put(start + i * size + at, kind, struct[k]!);
		}
		this.#scalar("i32", structs.length);
		return this.#size as Written;
	}

	/** Writes a table with the fields that differ from their default value. Unions have their number as `${name}Kind`. */
	table(description: TableDescription, values: Readonly<Record<string, number | boolean | undefined>> = {}): Written {
		const start = this.#size;
		const fields: { place: number; size: number; write: () => void }[] = [];
		let place = 4;
		for (const { name, kind, fallback = 0 } of description) {
			const value = Number(values[name] ?? (typeof kind === "string" && kind !== "string" ? fallback : 0));
			const isUnion = typeof kind === "object" && "union" in kind;
			if (isUnion) {
				const which = Number(values[`${name}Kind`] ?? 0);
				if (which !== 0) fields.push({ place, size: 1, write: () => this.#scalar("i8", which) });
				place += 2;
			}
			if (typeof kind === "string" && kind !== "string") {
				if (value !== fallback) fields.push({ place, size: scalarSizes[kind], write: () => this.#scalar(kind, value) });
			} else if (value !== 0) fields.push({ place, size: 4, write: () => this.#pointer(value as Written) });
			place += 2;
		}
		// Large fields come first, and the last ones first among those of one size.
		fields.sort((a, b) => b.size - a.size || b.place - a.place);
		let last = 4;
		const ends = fields.map((field) => {
			field.write();
			last = Math.max(last, field.place + 2);
			return this.#size;
		});
		this.#scalar("i32", 0);
		const end = this.#size as Written;
		const at = this.#grow(last);
		this.#bytes.fill(0, at, at + last);
		this.#view.setUint16(at, last, true);
		this.#view.setUint16(at + 2, end - start, true);
		for (const [i, field] of fields.entries()) this.#view.setUint16(at + field.place, end - ends[i]!, true);
		let layout = this.#size;
		const known = this.#layouts.find((other) => this.#isSame(this.#bytes.length - other, at, last));
		if (known === undefined) this.#layouts.push(layout);
		else {
			layout = known;
			this.#size = end;
		}
		this.#view.setInt32(this.#bytes.length - end, layout - end, true);
		return end;
	}

	#isSame(a: number, b: number, size: number): boolean {
		if (this.#view.getUint16(a, true) !== size) return false;
		for (let i = 2; i < size; i++) if (this.#bytes[a + i] !== this.#bytes[b + i]) return false;
		return true;
	}

	/** Ends the message with the table that it is. */
	finish(root: Written): Uint8Array {
		this.#align(this.#alignment, 4);
		this.#pointer(root);
		return this.#bytes.slice(this.#bytes.length - this.#size);
	}
}
