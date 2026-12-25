/** Messages to and from the kernel in Python: objects as JSON, and the memory of the arrays in them behind it. */

type Numbers =
	| Int8Array
	| Uint8Array
	| Int16Array
	| Uint16Array
	| Int32Array
	| Uint32Array
	| BigInt64Array
	| BigUint64Array
	| Float32Array
	| Float64Array;

/** The letters that Python has for the types of elements. */
const arrays = {
	b: Int8Array,
	B: Uint8Array,
	h: Int16Array,
	H: Uint16Array,
	i: Int32Array,
	I: Uint32Array,
	q: BigInt64Array,
	Q: BigUint64Array,
	f: Float32Array,
	d: Float64Array,
} as const;

const letters = new Map<unknown, string>(Object.entries(arrays).map(([letter, type]) => [type, letter]));

/** Bytes of the two lengths at the start. */
export const FRAME_START = 8;

const padded = (size: number): number => (size + 7) & ~7;

export function packFrame(message: object): Uint8Array<ArrayBuffer> {
	const parts: { readonly at: number; readonly bytes: Uint8Array }[] = [];
	let size = 0;
	const json = JSON.stringify(message, (_, value: unknown) => {
		if (!ArrayBuffer.isView(value)) return value;
		const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		const at = size;
		parts.push({ at, bytes });
		size += padded(bytes.length);
		return { $: [at, bytes.length, letters.get(value.constructor)!] };
	});
	const text = new TextEncoder().encode(json);
	const frame = new Uint8Array(FRAME_START + text.length + size);
	const view = new DataView(frame.buffer);
	view.setUint32(0, text.length, true);
	view.setUint32(4, size, true);
	frame.set(text, FRAME_START);
	for (const { at, bytes } of parts) frame.set(bytes, FRAME_START + text.length + at);
	return frame;
}

/** Reads a message. Its arrays are parts of `memory`, which must start at a multiple of 8 bytes. */
export function unpackFrame(json: Uint8Array, memory: Uint8Array): unknown {
	return JSON.parse(new TextDecoder().decode(json), (key, value: unknown) => {
		if (key !== "$" && typeof value === "object" && value !== null && "$" in value) {
			const [at, bytes, letter] = value.$ as [number, number, keyof typeof arrays];
			const type = arrays[letter] as new (buffer: ArrayBufferLike, start: number, length: number) => Numbers;
			return new type(memory.buffer, memory.byteOffset + at, bytes / arrays[letter].BYTES_PER_ELEMENT);
		}
		return value;
	});
}
