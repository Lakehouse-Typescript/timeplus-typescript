import assert from "node:assert/strict";
import { test } from "node:test";
import * as zlib from "node:zlib";
import { Deflater } from "../../src/common/compression/streams/deflate.ts";
import { Inflater } from "../../src/common/compression/streams/inflate.ts";
import { type ByteTransform, joinBytes, transformAll } from "../../src/common/compression/transform.ts";

const text = new TextEncoder().encode(Array.from({ length: 9000 }, (_, i) => `${i}\tline ${(i * 7919) % 1000}\n`).join(""));
const noise = Uint8Array.from({ length: 70000 }, (_, i) => Math.imul(i + 1, 0x9e3779b1) >>> 24);
const samples = [new Uint8Array(0), Uint8Array.of(7), new Uint8Array(100000), text, noise];

/** Gives the input in parts of a size. */
function inParts(transform: ByteTransform, bytes: Uint8Array, size: number): Uint8Array {
	const parts: Uint8Array[] = [];
	for (let i = 0; i < bytes.length; i += size) parts.push(transform.push(bytes.subarray(i, i + size)));
	return joinBytes([...parts, transform.finish()]);
}

const plain = (bytes: Uint8Array) => Uint8Array.from(bytes);

test("deflate, zlib and gzip", () => {
	for (const [frame, pack, unpack] of [
		["raw", zlib.deflateRawSync, zlib.inflateRawSync],
		["zlib", zlib.deflateSync, zlib.inflateSync],
		["gzip", zlib.gzipSync, zlib.gunzipSync],
	] as const) {
		for (const sample of samples) {
			for (const level of [1, 6]) assert.deepEqual(plain(unpack(inParts(new Deflater(frame, level), sample, 30000))), sample);
			assert.deepEqual(inParts(new Inflater(frame), pack(sample), 999), sample);
		}
	}
	const twice = joinBytes([zlib.gzipSync(text), zlib.gzipSync("more")]);
	assert.equal(transformAll(new Inflater("gzip"), twice).length, text.length + 4);
});

test("damaged deflate", () => {
	const packed = zlib.deflateSync(text);
	const inflate = (bytes: Uint8Array) => transformAll(new Inflater("zlib"), bytes);
	assert.throws(() => inflate(packed.subarray(0, 1000)), /^DbError: inflate failed: buffer error$/);
	assert.throws(() => inflate(new Uint8Array(0)), /inflate failed: buffer error/);
	assert.throws(() => inflate(text), /inflate failed: data error/);
	const wrongSum = Uint8Array.from(packed);
	wrongSum[packed.length - 1]! ^= 1;
	assert.throws(() => inflate(wrongSum), /inflate failed: data error/);
});
