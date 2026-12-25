import { type ByteString, bytesToString } from "../../common/bstr.ts";
import { ByteReader } from "../../common/bytes.ts";
import { Deflater } from "../../common/compression/streams/deflate.ts";
import { joinBytes } from "../../common/compression/transform.ts";
import type { AvroDecoder } from "./decoder.ts";
import { AvroEncoder } from "./encoder.ts";
import { avroError } from "./errors.ts";
import { AvroFileReader, MAGIC, SYNC_SIZE } from "./file.ts";
import { type AvroNode, parseSchema, resolved } from "./schema.ts";

/** Small files of Avro as a whole, for lists that the engine itself keeps in them. */

/** A long is a bigint, and texts and bytes are byte strings. Of a union there is only the value. */
export type AvroValue = null | boolean | number | bigint | ByteString | readonly AvroValue[] | AvroRecord;
export interface AvroRecord {
	readonly [name: string]: AvroValue;
}

function readItems<Item>(decoder: AvroDecoder, read: () => Item): Item[] {
	const items: Item[] = [];
	for (let count = decoder.items(); count > 0; count = decoder.items()) for (let i = 0; i < count; i++) items.push(read());
	return items;
}

function readValue(node: AvroNode, decoder: AvroDecoder): AvroValue {
	const { leaves, names } = node;
	switch (node.type) {
		case "null":
			return null;
		case "boolean":
			return decoder.bool();
		case "int":
			return decoder.int();
		case "long":
			decoder.long();
			return (BigInt(decoder.high) << 32n) | BigInt(decoder.low >>> 0);
		case "float":
			return decoder.float();
		case "double":
			return decoder.double();
		case "string":
		case "bytes":
			return decoder.string();
		case "fixed":
			return bytesToString(decoder.take(node.size));
		case "enum":
			return names[decoder.index()] ?? null;
		case "union": {
			const branch = leaves[decoder.index()];
			if (!branch) throw avroError("Not that many branches");
			return readValue(branch, decoder);
		}
		case "record":
			return Object.fromEntries(leaves.map((leaf, i) => [names[i]!, readValue(leaf, decoder)]));
		case "array":
			return readItems(decoder, () => readValue(leaves[0]!, decoder));
		case "map":
			return Object.fromEntries(readItems(decoder, () => [decoder.string(), readValue(leaves[1]!, decoder)]));
		case "symbolic":
			return readValue(resolved(node), decoder);
	}
}

/** All records of a file. */
export function readRecords(file: Uint8Array): AvroRecord[] {
	const reader = new AvroFileReader(new ByteReader(file));
	const records: AvroRecord[] = [];
	reader.start();
	while (reader.next()) records.push(readValue(reader.schema, reader.values) as AvroRecord);
	return records;
}

/** Writes a value of the types that such lists have. */
function writeValue(node: AvroNode, value: AvroValue | undefined, out: AvroEncoder): void {
	const { leaves, names } = node;
	const text = (bytes: ByteString): void => {
		out.int(bytes.length);
		out.text(bytes);
	};
	switch (node.type) {
		case "null":
			return;
		case "boolean":
			out.u8(Number(value));
			return;
		case "int":
			out.int(Number(value));
			return;
		case "long": {
			const long = BigInt(value as bigint | number);
			out.long(Number(BigInt.asIntN(32, long)), Number(BigInt.asIntN(32, long >> 32n)));
			return;
		}
		case "string":
		case "bytes":
			text(value as ByteString);
			return;
		case "union": {
			const branch = leaves.findIndex(({ type }) => (type === "null") === (value === null || value === undefined));
			out.int(branch);
			writeValue(leaves[branch]!, value, out);
			return;
		}
		case "record":
			for (const [i, leaf] of leaves.entries()) writeValue(leaf, (value as AvroRecord)[names[i]!], out);
			return;
		case "array": {
			const items = value as readonly AvroValue[];
			if (items.length > 0) out.int(items.length);
			for (const item of items) writeValue(leaves[0]!, item, out);
			out.u8(0);
			return;
		}
		default:
			throw avroError(`Cannot write values of type ${node.type}`);
	}
}

/** A compressed file. `schema` is JSON, and stands in the file as it is, just as all `facts`. */
export function writeRecords(schema: ByteString, records: readonly AvroRecord[], facts: Readonly<Record<string, ByteString>>): Uint8Array {
	const values = new AvroEncoder(1024);
	const node = parseSchema(schema);
	for (const record of records) writeValue(node, record, values);
	const deflater = new Deflater("raw");
	const block = joinBytes([deflater.push(values.view()).slice(), deflater.finish()]);
	const sync = crypto.getRandomValues(new Uint8Array(SYNC_SIZE));
	const file = new AvroEncoder(block.length + 4096);
	file.append(MAGIC);
	const head = Object.entries({ "avro.codec": "deflate", "avro.schema": schema, ...facts });
	file.int(head.length);
	for (const text of head.flat()) {
		file.int(text.length);
		file.text(text);
	}
	file.u8(0);
	file.append(sync);
	file.int(records.length);
	file.int(block.length);
	file.append(block);
	file.append(sync);
	return file.view().slice();
}
