import { bytesToString } from "../../common/bstr.ts";
import { ByteWriter } from "../../common/bytes.ts";

/** Documents as MongoDB stores and sends them. Texts are byte strings. */

/** Each kind of value and its number. */
export const kinds = {
	double: 1,
	string: 2,
	document: 3,
	array: 4,
	binary: 5,
	undefined: 6,
	oid: 7,
	bool: 8,
	date: 9,
	null: 10,
	regex: 11,
	dbpointer: 12,
	code: 13,
	symbol: 14,
	codewscope: 15,
	int32: 16,
	timestamp: 17,
	int64: 18,
	decimal128: 19,
	maxkey: 127,
	minkey: 255,
} as const;

const names = new Map<number, string>(Object.entries(kinds).map(([name, kind]) => [kind, name]));

export const kindName = (kind: number): string => names.get(kind) ?? "?";

/** Kinds of binary values. */
export const binaryKinds = {
	binary: 0,
	function: 1,
	binary_deprecated: 2,
	uuid_deprecated: 3,
	uuid: 4,
	md5: 5,
	encrypted: 6,
	column: 7,
	user: 128,
};

export function binaryKindName(kind: number): string {
	return Object.entries(binaryKinds).find(([, number]) => number === kind)?.[0] ?? "?";
}

export class BsonError extends Error {}

/** How many bytes the value at a place has. */
function sizeOf(kind: number, bytes: Uint8Array, view: DataView, at: number): number {
	const zeroAfter = (from: number): number => {
		const end = bytes.indexOf(0, from);
		if (end < 0) throw new BsonError("A text in a document has no end");
		return end + 1;
	};
	switch (kind) {
		case kinds.undefined:
		case kinds.null:
		case kinds.maxkey:
		case kinds.minkey:
			return 0;
		case kinds.bool:
			return 1;
		case kinds.int32:
			return 4;
		case kinds.double:
		case kinds.date:
		case kinds.timestamp:
		case kinds.int64:
			return 8;
		case kinds.oid:
			return 12;
		case kinds.decimal128:
			return 16;
		case kinds.string:
		case kinds.code:
		case kinds.symbol:
			return 4 + view.getInt32(at, true);
		case kinds.dbpointer:
			return 16 + view.getInt32(at, true);
		case kinds.binary:
			return 5 + view.getInt32(at, true);
		case kinds.document:
		case kinds.array:
		case kinds.codewscope:
			return view.getInt32(at, true);
		case kinds.regex:
			return zeroAfter(zeroAfter(at)) - at;
		default:
			throw new BsonError(`A document has a value of the unknown kind ${kind}`);
	}
}

/** Walks over the values of a document, and makes nothing of those that nobody asks for. */
export class BsonCursor {
	bytes: Uint8Array = new Uint8Array();
	view: DataView = new DataView(new ArrayBuffer(0));
	/** Of the value that the cursor stands on. */
	kind = 0;
	nameStart = 0;
	nameEnd = 0;
	start = 0;
	end = 0;
	#last = 0;

	/** Stands before the first value of the document at a place. */
	open(bytes: Uint8Array, view: DataView, at: number): this {
		this.bytes = bytes;
		this.view = view;
		const size = view.getInt32(at, true);
		if (size < 5 || at + size > bytes.length) throw new BsonError("A document has a wrong length");
		this.end = at + 4;
		this.#last = at + size - 1;
		return this;
	}

	/** Goes to the next value, if there is one. */
	next(): boolean {
		const { bytes, view } = this;
		const at = this.end;
		if (at >= this.#last) return false;
		this.kind = bytes[at]!;
		this.nameStart = at + 1;
		let end = at + 1;
		while (bytes[end] !== 0) if (++end > this.#last) throw new BsonError("A name in a document has no end");
		this.nameEnd = end;
		this.start = end + 1;
		this.end = this.start + sizeOf(this.kind, bytes, view, this.start);
		if (this.end > this.#last || this.end < this.start) throw new BsonError("A document has a value that is too long");
		return true;
	}

	get name(): string {
		return bytesToString(this.bytes, this.nameStart, this.nameEnd);
	}

	/** The text of a string, a symbol or some code. */
	get text(): string {
		return bytesToString(this.bytes, this.start + 4, this.end - 1);
	}

	/** Any number as one of JavaScript, others as 0. */
	get number(): number {
		const { kind, start, view } = this;
		if (kind === kinds.int32) return view.getInt32(start, true);
		if (kind === kinds.double) return view.getFloat64(start, true);
		if (kind === kinds.int64 || kind === kinds.date) return Number(view.getBigInt64(start, true));
		return kind === kinds.bool ? this.bytes[start]! : 0;
	}
}

export const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** A value that is ready to be sent. */
export class BsonValue {
	readonly kind: number;
	readonly bytes: Uint8Array;

	constructor(kind: number, bytes: Uint8Array) {
		this.kind = kind;
		this.bytes = bytes;
	}
}

/** What commands are made of. Whole numbers of up to 32 bits are sent as such, `bigint` as 64 bits. */
export type Bson = null | boolean | number | bigint | string | BsonValue | readonly Bson[] | { readonly [name: string]: Bson | undefined };

const isList = (value: Bson): value is readonly Bson[] => Array.isArray(value);

/** Writes documents. Lengths are filled in when a document ends. */
export class BsonWriter extends ByteWriter {
	/** Starts a document and gives its place, for {@link close}. */
	open(): number {
		this.i32(0);
		return this.length - 4;
	}

	close(start: number): void {
		this.u8(0);
		this.setLength(start, this.length - start);
	}

	setLength(at: number, length: number): void {
		for (let i = 0; i < 4; i++) this.bytes[at + i] = length >>> (8 * i);
	}

	/** What stands before a value. */
	name(kind: number, name: string): void {
		this.u8(kind);
		this.text(name);
		this.u8(0);
	}

	sizedText(text: string): void {
		this.i32(text.length + 1);
		this.text(text);
		this.u8(0);
	}

	value(name: string, value: Bson): void {
		if (value === null) this.name(kinds.null, name);
		else if (typeof value === "boolean") {
			this.name(kinds.bool, name);
			this.u8(value ? 1 : 0);
		} else if (typeof value === "string") {
			this.name(kinds.string, name);
			this.sizedText(value);
		} else if (typeof value === "bigint") {
			this.name(kinds.int64, name);
			this.u64(value);
		} else if (typeof value === "number") {
			const isWhole = (value | 0) === value && !Object.is(value, -0);
			this.name(isWhole ? kinds.int32 : kinds.double, name);
			if (isWhole) this.i32(value);
			else this.f64(value);
		} else if (value instanceof BsonValue) {
			this.name(value.kind, name);
			this.append(value.bytes);
		} else {
			this.name(isList(value) ? kinds.array : kinds.document, name);
			this.document(value);
		}
	}

	/** Leaves out what is `undefined`. */
	document(value: readonly Bson[] | { readonly [name: string]: Bson | undefined }): void {
		const start = this.open();
		for (const [name, one] of Object.entries(value)) if (one !== undefined) this.value(name, one);
		this.close(start);
	}
}

/** Reads the value that a cursor stands on. What commands and their answers do not have comes as its bytes. */
function read(cursor: BsonCursor): Bson {
	const { kind, bytes, view, start, end } = cursor;
	switch (kind) {
		case kinds.null:
		case kinds.undefined:
			return null;
		case kinds.bool:
			return bytes[start] === 1;
		case kinds.string:
			return cursor.text;
		case kinds.int32:
		case kinds.double:
			return cursor.number;
		case kinds.int64:
		case kinds.date:
			return view.getBigInt64(start, true);
		case kinds.array:
			return Object.values(readDocument(bytes, view, start));
		case kinds.document:
			return readDocument(bytes, view, start);
		default:
			return new BsonValue(kind, bytes.slice(start, end));
	}
}

export type Document = { [name: string]: Bson };

/** Reads a whole document, such as the answer to a command. */
export function readDocument(bytes: Uint8Array, view: DataView = viewOf(bytes), at = 0): Document {
	const cursor = new BsonCursor().open(bytes, view, at);
	const document: Document = {};
	while (cursor.next()) document[cursor.name] = read(cursor);
	return document;
}

let counter = Math.floor(Math.random() * 0x1000000);
const random = crypto.getRandomValues(new Uint8Array(5));

/** Writes a new id: the time, bytes of this process, and a number that counts. */
export function writeNewId(output: ByteWriter): void {
	const time = Math.floor(Date.now() / 1000);
	output.reserve(12);
	for (let shift = 24; shift >= 0; shift -= 8) output.u8(time >>> shift);
	output.append(random);
	for (let shift = 16; shift >= 0; shift -= 8) output.u8(counter >>> shift);
	counter = (counter + 1) & 0xffffff;
}
