/**
 * Text inside the engine is a byte string: a JavaScript string whose characters stand for one byte each (codes 0 to 255).
 * It holds any bytes without loss, compares in byte order with `<`, and V8 stores it with one byte per character.
 * Text is converted at the edges only, with {@link encodeUtf8} on the way in and {@link decodeUtf8} on the way out.
 */
export type ByteString = string;

interface NodeBuffer extends Uint8Array {
	latin1Slice(start: number, end: number): string;
	latin1Write(text: string, offset: number): number;
	utf8Slice(start: number, end: number): string;
}

const NodeBufferClass = (
	globalThis as unknown as { Buffer?: { from(buffer: ArrayBufferLike, offset: number, length: number): NodeBuffer } }
).Buffer;

const wrappers = new WeakMap<Uint8Array, NodeBuffer>();

function wrap(bytes: Uint8Array): NodeBuffer {
	if ("latin1Slice" in bytes) return bytes as NodeBuffer;
	let wrapped = wrappers.get(bytes);
	if (!wrapped) {
		wrapped = NodeBufferClass!.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		wrappers.set(bytes, wrapped);
	}
	return wrapped;
}

const fromCharCode = String.fromCharCode;

/** Reads bytes `[start, end)` as a byte string. */
export function bytesToString(bytes: Uint8Array, start = 0, end: number = bytes.length): ByteString {
	const length = end - start;
	if (length <= 0) return "";
	if (length === 1) return fromCharCode(bytes[start]!);
	if (length < 12) {
		let text = "";
		for (let i = start; i < end; i++) text += fromCharCode(bytes[i]!);
		return text;
	}
	if (NodeBufferClass) return wrap(bytes).latin1Slice(start, end);
	let text = "";
	for (let i = start; i < end; i += 8192)
		text += fromCharCode.apply(null, bytes.subarray(i, Math.min(end, i + 8192)) as unknown as number[]);
	return text;
}

/** Writes a byte string into `target` at `offset`; the caller makes sure that it fits. */
export function writeString(target: Uint8Array, offset: number, text: ByteString): void {
	const length = text.length;
	if (length < 24 || !NodeBufferClass) {
		for (let i = 0; i < length; i++) target[offset + i] = text.charCodeAt(i);
	} else wrap(target).latin1Write(text, offset);
}

/** The bytes of a byte string. */
export function stringToBytes(text: ByteString): Uint8Array {
	const bytes = new Uint8Array(text.length);
	writeString(bytes, 0, text);
	return bytes;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

function isAscii(text: string): boolean {
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 127) return false;
	return true;
}

/** Turns ordinary JavaScript text into the byte string of its UTF-8 form. */
export function encodeUtf8(text: string): ByteString {
	return isAscii(text) ? text : bytesToString(encoder.encode(text));
}

/** Turns a byte string that holds UTF-8 into ordinary JavaScript text. Bytes that are not UTF-8 become U+FFFD. */
export function decodeUtf8(text: ByteString): string {
	return isAscii(text) ? text : decoder.decode(stringToBytes(text));
}
