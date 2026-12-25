import assert from "node:assert/strict";
import { test } from "node:test";
import * as zlib from "node:zlib";
import {
	type CompressionMethod,
	chooseCompressionMethod,
	chooseHttpCompressionMethod,
	compress,
	compressStream,
	decompress,
	decompressStream,
	SnappyFrameCompressor,
	SnappyFrameDecompressor,
	snappyCompress,
	snappyDecompress,
} from "../../src/common/compression/index.ts";
import { Deflater } from "../../src/common/compression/streams/deflate.ts";
import { Inflater } from "../../src/common/compression/streams/inflate.ts";
import { type ByteTransform, joinBytes, transformAll } from "../../src/common/compression/transform.ts";
import { useNodeModules } from "../../src/common/node.ts";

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
	// As Avro files of Python have it: most of the checksum of zlib comes after the data.
	for (const sample of samples) assert.deepEqual(transformAll(new Inflater("raw"), zlib.deflateSync(sample).subarray(2, -1)), sample);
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

/** `select number, to_string(number * 7919), 'some text' from numbers(20) format TSV` as Proton sends it with each method. */
const fromProton = {
	gzip: "H4sIAAAAAAAAA1TPqxFCURAEUT1EQQg7+78BISkETxA+VajBtjptMLxfz8f9enyuGzGHR4KDtbFSAh5TIyUR7GkphTh1Skojp5hSBlUZIWXREeVSDoY+VKD9hH9mYoemajpOmSubAZqfVDgTpG0rnQVyZxXPBr3HlM8BI9t1gAumV+oCD1iWrRNfAAAA//8DAB6VOdN0AQAA",
	deflate:
		"eF5Uz6sRQlEQBFE9REEIO/u/ASEpBE8QPlWowbY6bTC8X8/H/Xp8rhsxh0eCg7WxUgIeUyMlEexpKYU4dUpKI6eYUgZVGSFl0RHlUg6GPlSg/YR/ZmKHpmo6TpkrmwGan1Q4E6RtK50FcmcVzwa9x5TPASPbdYALplfqAg9Ylq0TXwAAAP//AwDVbWT4",
	br: "H3MBAAD+fY4fv4QC3N3+CGEnKIhieIB65CGFtvBBbH0UlParyfT9vF/P3+v/e6A5bny7qI3NIY+pcSroaZfi6sqtnCI9qsoIrzqi3KfBh8Fe7t8H2sFcuK7MC0KYXwpSYNuCEuysoIX3mGBEZLtgRXql4ERZNg==",
	xz: "/Td6WFoAAATm1rRGAgEEACEBFACP5AMt4AFzAJ9dABgCXATmbzfLodEfiqEAm9PGoXs9MHs9lrAxFWa0Mrbd73fRi7MKK6svt5JjCKWTa+cKERYxSiq0EYOQQr12yaTtJBMJussPgjZKJYodggoXkCDvIPN6wGEUzMHnLyttW+udwoqdFI0edFOAHzKa5dTp5GJaCUY+qOkl2hCSx7lM2sJ2iFH/O0KlTLxHppo/cucvx/zmXagxTG0qPV+iAAAAlXSn7Xrxa+wAAbsB9AIAAEVLuISxxGf7AgAAAAAEWVo=",
	zstd: "KLUv/QRYhAQAMokWFKAlxRwAfX5eAMBDREREiEK/qAxWRlE3pxK6uBjNveNMro2H39owvjSlxJ0lKivHhz3+5GtKzVhxhqp6dB3VKiunZWdP6epGOjhYV/K8LhgGhGEgAAQINBoBFABIM7jROE40jguN40DjuM84zjOO64wzOePqZgdK5mJgDDAGGAOMAcYAY4AxNY1BxmQCCAAACgEAAJFkc2c=",
	lz4: "BCJNGEBQd9oAAAD3BTAJMAlzb21lIHRleHQKMQk3OTE5EQB3MgkxNTgzOBIAdzMJMjM3NTcSAHc0CTMxNjc2EgB3NQkzOTU5NRIAdzYJNDc1MTQSAHc3CTU1NDMzEgB3OAk2MzM1MhIAdzkJNzEyNzESACExMKIACbQAaDEJODcxMLYAeDEyCTk1MDK3AIgxMwkxMDI5NLkAiDE0CTExMDg2uwCIMTUJMTE4Nzi9AIgxNgkxMjY3ML8AiDE3CTEzNDYywQCIMTgJMTQyNTTDAPAEMTkJMTUwNDYxCXNvbWUgdGV4dAEAAIAKAAAAAA==",
	bz2: "QlpoMzFBWSZTWVYS5w0AAChZgAAwQAB/4AICjEAwAK0hqaMeohQaCmTEyDIwSmSCGINNSVe+d6AAdtrbLNp4kq7AADxLC9pYWs6zzOGyqxSbUmZEm2qtoXSKq4ni3F5oaTT25kl49S5WbZsm5iR1rk3dPEtW34p3YiLqJI3Duqomr4CNZTomT4lhe0sL6lheJQVCDYQbCDYQfi7kinChIKwlzho=",
} as const;
const wanted = Array.from({ length: 20 }, (_, i) => `${i}\t${i * 7919}\tsome text\n`).join("");
const methods = [...(Object.keys(fromProton) as (keyof typeof fromProton)[]), "none"] as const;

/** Runs a test once with Node.js and once without it. */
async function bothWays(run: () => void | Promise<void>): Promise<void> {
	try {
		for (const use of [true, false]) {
			useNodeModules(use);
			await run();
		}
	} finally {
		useNodeModules(true);
	}
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for await (const part of stream) parts.push(part);
	return joinBytes(parts);
}

function* cut(bytes: Uint8Array, size: number): Generator<Uint8Array> {
	for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

test("answers of Proton are decompressed", () =>
	bothWays(async () => {
		for (const [method, packed] of Object.entries(fromProton) as [CompressionMethod, string][]) {
			const bytes = plain(Buffer.from(packed, "base64"));
			assert.equal(Buffer.from(decompress(method, bytes)).toString(), wanted, method);
			assert.equal(Buffer.from(await collect(decompressStream(method, cut(bytes, 7)))).toString(), wanted, method);
			if (method === "br") continue;
			// Several streams may follow each other.
			const twice = collect(decompressStream(method, cut(joinBytes([bytes, bytes]), 100)));
			if (method === "bz2") await assert.rejects(twice, /bzip2 decoder finished, but input stream has not exceeded: error code: 4/);
			else assert.equal((await twice).length, 2 * wanted.length, method);
		}
	}));

test("every method and every sample", () =>
	bothWays(async () => {
		for (const method of methods) {
			for (const sample of samples) {
				const packed = compress(method, sample);
				assert.deepEqual(plain(decompress(method, packed)), sample, method);
				const stream = await collect(compressStream(method, cut(sample, 30011)));
				assert.deepEqual(plain(await collect(decompressStream(method, cut(stream, 9973)))), sample, method);
			}
		}
	}));

test("errors of streams", () =>
	bothWays(async () => {
		const xz = (name: string) => `DbError: lzma_stream_decoder failed: error code: error codeL ${name}; lzma version: 5.3.1alpha`;
		const expected: [method: CompressionMethod, cutOff: string | undefined, noise: string][] = [
			["gzip", "DbError: inflate failed: buffer error", "DbError: inflate failed: data error"],
			["deflate", "DbError: inflate failed: buffer error", "DbError: inflate failed: data error"],
			["br", "DbError: brotli decode error", "DbError: brotli decode error"],
			["xz", xz("LZMA_BUF_ERROR"), xz("LZMA_FORMAT_ERROR")],
			["zstd", undefined, "DbError: Zstd stream encoding failed: error 'Unknown frame descriptor'; zstd version: 1.5.7"],
			["lz4", undefined, "DbError: LZ4 decompression failed. LZ4F version: 100. Error: ERROR_frameType_unknown"],
			["bz2", "DbError: Unexpected end of bzip2 archive", "DbError: bzip2 stream decoder failed: error code: -5"],
		];
		for (const [method, cutOff, noiseError] of expected) {
			const packed = Buffer.from(fromProton[method as keyof typeof fromProton], "base64");
			for (const decode of [
				async (bytes: Uint8Array) => decompress(method, bytes),
				(bytes: Uint8Array) => collect(decompressStream(method, cut(bytes, 5000))),
			]) {
				const outcome = (bytes: Uint8Array) => decode(bytes).then(() => undefined, String);
				assert.equal(await outcome(packed.subarray(0, 60)), cutOff, method);
				assert.equal(await outcome(noise), noiseError, method);
			}
		}
		assert.throws(() => compress("snappy", text), /Unsupported compression method/);
	}));

test("snappy", () => {
	for (const sample of samples) {
		const packed = snappyCompress(sample);
		assert.deepEqual(snappyDecompress(packed), sample);
		assert.deepEqual(inParts(new SnappyFrameDecompressor(), inParts(new SnappyFrameCompressor(), sample, 30000), 999), sample);
		// Hadoop writes sizes with the highest byte first.
		const hadoop = new Uint8Array(8 + packed.length);
		new DataView(hadoop.buffer).setInt32(0, sample.length);
		new DataView(hadoop.buffer).setInt32(4, packed.length);
		hadoop.set(packed, 8);
		if (sample.length > 0) assert.deepEqual(plain(decompress("snappy", hadoop)), sample);
	}
	// From the description of the format: literals, and a copy that overlaps itself.
	assert.equal(Buffer.from(snappyDecompress(Uint8Array.of(11, 0x08, 97, 98, 99, 0x11, 3))).toString(), "abcabcabcab");
	assert.throws(() => snappyDecompress(Uint8Array.of(5, 0, 97)), /snappy decode error: INVALID_INPUT/);
	assert.throws(() => decompress("snappy", Uint8Array.of(0, 0, 0, 5, 0, 0)), /hadoop snappy decode error: NEEDS_MORE_INPUT/);
});

test("the method for a file or a request", () => {
	for (const [path, hint, method] of [
		["a.tsv.gz", "", "gzip"],
		["a.tsv.gz", "auto", "gzip"],
		["a.tsv.gz", "none", "none"],
		["a.tsv.GZ", "br", "br"],
		["a.b/c.ZST", "", "zstd"],
		["a.lzma", "", "xz"],
		["a.tsv", "", "none"],
		["a", "deflate", "deflate"],
	] as const) {
		assert.equal(chooseCompressionMethod(path, hint), method);
	}
	assert.throws(() => chooseCompressionMethod("a", "zip"), /^DbError: Unknown compression method 'zip'\. Only 'auto', 'none', 'gzip'/);
	assert.equal(chooseHttpCompressionMethod("gzip, deflate, br"), "br");
	assert.equal(chooseHttpCompressionMethod("identity"), "none");
});
