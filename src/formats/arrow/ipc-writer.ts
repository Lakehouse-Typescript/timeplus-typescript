import type { ByteWriter } from "../../common/bytes.ts";
import { type ArrayData, layoutOf } from "./array-data.ts";
import { packBuffer } from "./body-codecs.ts";
import {
	type BlockPlace,
	type BodyCodec,
	type BufferPlace,
	type FieldNode,
	numberDictionaries,
	type WrittenBatch,
	writeBatchMessage,
	writeDictionaryMessage,
	writeFooter,
	writeSchemaMessage,
} from "./messages.ts";
import type { ArrowField, ArrowType } from "./types.ts";

const noBytes = new Uint8Array(0);

const roundUp = (size: number, step: number): number => Math.ceil(size / step) * step;

/** Buffers of slices keep up to so many bytes that stand behind them, because Arrow lets them. */
const SLACK = 64;

function copyBits(bits: Uint8Array, start: number, count: number): Uint8Array {
	const copy = new Uint8Array(Math.ceil(count / 8));
	const shift = start & 7;
	const first = start >> 3;
	for (let i = 0; i < copy.length; i++)
		copy[i] = shift === 0 ? bits[first + i]! : (bits[first + i]! >> shift) | (bits[first + i + 1]! << (8 - shift));
	const rest = count & 7;
	if (rest !== 0) copy[copy.length - 1]! &= (1 << rest) - 1;
	return copy;
}

function countZeros(bits: Uint8Array, start: number, count: number): number {
	let zeros = 0;
	for (let i = start; i < start + count; i++) zeros += ((bits[i >> 3]! >> (i & 7)) & 1) ^ 1;
	return zeros;
}

/** Collects the buffers of a batch, for which rows can be taken out of the middle of arrays. */
class BatchSerializer {
	readonly nodes: FieldNode[] = [];
	readonly buffers: Uint8Array[] = [];

	add(data: ArrayData, start: number, count: number): void {
		const isPart = start !== 0;
		const [bits, second, third] = data.buffers;
		const nullCount = bits && (isPart || count < data.length) ? countZeros(bits, start, count) : data.nullCount;
		this.nodes.push({ length: count, nullCount });
		const [, kind] = layoutOf(data.type);
		const addBits = (from: Uint8Array): void => {
			const isWhole = !isPart && roundUp(Math.ceil(count / 8), SLACK) >= from.length;
			this.buffers.push(isWhole ? from : copyBits(from, start, count));
		};
		if (nullCount > 0) addBits(bits!);
		else this.buffers.push(noBytes);
		if (kind === "bits") addBits(second!);
		else if (typeof kind === "object") {
			const { width } = kind;
			const isWhole = !isPart && roundUp(count * width, SLACK) >= second!.length;
			const from = start * width;
			this.buffers.push(isWhole ? second! : second!.subarray(from, Math.min(second!.length, from + roundUp(count * width, 8))));
		} else if (kind === "offsets") {
			const offsets = new Uint32Array(second!.buffer as ArrayBuffer, second!.byteOffset, data.length + 1);
			const from = offsets[start]!;
			const to = offsets[start + count]!;
			let own = offsets.subarray(start, start + count + 1);
			if (from !== 0) own = own.map((offset) => offset - from);
			this.buffers.push(new Uint8Array(own.buffer as ArrayBuffer, own.byteOffset, own.byteLength));
			if (third) {
				const isWhole = !isPart && to >= third.length;
				this.buffers.push(isWhole ? third : third.subarray(from, Math.min(third.length, from + roundUp(to - from, SLACK))));
			} else this.add(data.children[0]!, from, to - from);
			return;
		}
		for (const child of data.children) this.add(child, start, count);
	}
}

/** Writes batches with a list of their places for files, or without it for streams. */
export class ArrowWriter {
	readonly #output: ByteWriter;
	readonly #fields: readonly ArrowField[];
	readonly #isFile: boolean;
	readonly #codec: BodyCodec;
	readonly #ids: ReadonlyMap<ArrowType, number>;
	readonly #written = new Map<number, ArrayData>();
	readonly #dictionaries: BlockPlace[] = [];
	readonly #batches: BlockPlace[] = [];
	readonly #taken: () => number;
	#hasStarted = false;

	/** `taken` says how many bytes there were before those that `output` holds. */
	constructor(output: ByteWriter, fields: readonly ArrowField[], isFile: boolean, codec: BodyCodec, taken: () => number) {
		this.#output = output;
		this.#fields = fields;
		this.#isFile = isFile;
		this.#codec = codec;
		this.#ids = numberDictionaries(fields);
		this.#taken = taken;
	}

	#start(): void {
		if (this.#hasStarted) return;
		this.#hasStarted = true;
		if (this.#isFile) this.#output.text("ARROW1\0\0");
		this.#message(writeSchemaMessage(this.#fields, this.#ids), 0);
	}

	/** Writes a message and gives its place and size; its body has to follow. */
	#message(message: Uint8Array, bodyLength: number): BlockPlace {
		const output = this.#output;
		const offset = this.#taken() + output.length;
		const size = roundUp(message.length, 8);
		output.i32(-1);
		output.i32(size);
		output.append(message);
		output.append(noBytes.length < size - message.length ? new Uint8Array(size - message.length) : noBytes);
		return { offset, metadataLength: size + 8, bodyLength };
	}

	#batch(arrays: readonly ArrayData[], start: number, rows: number, write: (batch: WrittenBatch) => Uint8Array): BlockPlace {
		const serializer = new BatchSerializer();
		for (const array of arrays) serializer.add(array, start, rows);
		const codec = this.#codec;
		const packed = serializer.buffers.map((bytes) => packBuffer(codec, bytes));
		const buffers: BufferPlace[] = [];
		let end = 0;
		for (const { length } of packed) {
			buffers.push({ offset: end, length });
			end += roundUp(length, 8);
		}
		const place = this.#message(write({ length: rows, nodes: serializer.nodes, buffers, bodyLength: end, codec }), end);
		const output = this.#output;
		output.reserve(end);
		for (const bytes of packed) {
			output.append(bytes);
			for (let i = bytes.length; i % 8 !== 0; i++) output.u8(0);
		}
		return place;
	}

	/** Writes the values that dictionaries have got since the last batch. */
	#writeDictionaries(data: ArrayData): void {
		for (const child of data.children) this.#writeDictionaries(child);
		if (!data.dictionary) return;
		const id = this.#ids.get(data.type)!;
		const values = data.dictionary.parts[0]!;
		const last = this.#written.get(id);
		if (last === values) return;
		this.#written.set(id, values);
		const start = last?.length ?? 0;
		if (last && values.length === start) return;
		const place = this.#batch([values], start, values.length - start, (batch) => writeDictionaryMessage(batch, id, last !== undefined));
		this.#dictionaries.push(place);
	}

	/** Writes rows as batches with at most `most` rows each. */
	write(arrays: readonly ArrayData[], rows: number, most: number): void {
		this.#start();
		if (rows > 0) for (const array of arrays) this.#writeDictionaries(array);
		for (let start = 0; start < rows; start += most) {
			this.#batches.push(this.#batch(arrays, start, Math.min(most, rows - start), writeBatchMessage));
		}
	}

	finish(): void {
		this.#start();
		const output = this.#output;
		output.i32(-1);
		output.i32(0);
		if (!this.#isFile) return;
		const footer = writeFooter(this.#fields, this.#ids, this.#dictionaries, this.#batches);
		output.append(footer);
		output.i32(footer.length);
		output.text("ARROW1");
	}
}
