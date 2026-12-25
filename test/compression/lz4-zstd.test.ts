import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";
import { compressBlock, defaultCodec } from "../../src/common/compression/index.ts";
import { lz4Bound, lz4CompressHighInto, lz4CompressInto, lz4DecompressInto } from "../../src/common/compression/lz4.ts";
import { transformAll } from "../../src/common/compression/transform.ts";
import { ZstdDecompressor, zstdDecompressInto } from "../../src/common/compression/zstd-decode.ts";
import { ZstdCompressor, zstdBound, zstdCompressInto } from "../../src/common/compression/zstd-encode.ts";

/** Numbers that look random but are the same each time. */
function random(seed: number): () => number {
	return () => {
		seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
		return seed >>> 16;
	};
}

/** Data that can be compressed more or less well. */
function samples(): Uint8Array[] {
	const next = random(1);
	const words = ["select", "from", "where", "stream", "timeplus", "(a, b)", "12345", "\n"];
	const text = Buffer.from(Array.from({ length: 30000 }, () => words[next() % words.length]).join(" "));
	return [
		new Uint8Array(0),
		new Uint8Array([1]),
		new Uint8Array(12).fill(3),
		new Uint8Array(200000).fill(9),
		new Uint8Array(text),
		new Uint8Array(text.subarray(0, 700)),
		Uint8Array.from({ length: 50000 }, () => next()),
		new Uint8Array(Uint32Array.from({ length: 60000 }, (_, i) => i * 3 + (next() & 1)).buffer),
	];
}

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(b);

describe("LZ4 blocks", () => {
	it("come back the same", () => {
		for (const data of samples()) {
			for (const compress of [lz4CompressInto, lz4CompressHighInto]) {
				const packed = new Uint8Array(lz4Bound(data.length));
				const end = compress(data, 0, data.length, packed, 0);
				const out = new Uint8Array(data.length);
				assert.ok(lz4DecompressInto(packed, 0, end, out, 0, out.length));
				assert.ok(same(out, data));
				if (end > 5) assert.ok(!lz4DecompressInto(packed, 0, end - 3, out, 0, out.length));
			}
		}
	});

	it("are the bytes that a server writes", () => {
		const repeats = (i: number): number => (i % 13) * (Math.floor(i / 100) % 7) + Math.floor((i % 1000) / 333) + 1;
		const noise = (i: number): number => Math.imul(i, 0x9e3779b1) >>> 24;
		const mixed = (i: number): number => (i % 97 < 60 ? (i * i) % 251 : i % 7);
		// Sizes and checksums of the blocks of a column that Proton 3.0.33 stored. From 65547 bytes on it searches in another way.
		const expected: [bytes: number, value: (i: number) => number, size: number, checksum: string][] = [
			[12, repeats, 38, "cc31ef2ae5d68f61234b3bf28dc27ef8"],
			[13, repeats, 35, "91f42f1557a0e193f1156529a5e631e4"],
			[300, repeats, 70, "da78604d4f2a7e0b358e0fceaba8e747"],
			[300, noise, 328, "94401955e33b7b03e7941314f3ed11d0"],
			[300, mixed, 243, "262e5f75bcd8e32f5afb1b82e21289d3"],
			[65546, repeats, 6139, "e019ac1a8fa3e5c334c7fe817c6e10e6"],
			[65546, noise, 7599, "096ff4e95799eab6dd61169add518b03"],
			[65546, mixed, 10473, "d195a8cee6759ed1e000b1f7adf1975c"],
			[65547, repeats, 5809, "4f6d4eba1374d31ed446655c1d65e7a3"],
			[65547, noise, 6291, "e61af7523532ec93325fb277cb50217a"],
			[65547, mixed, 10829, "a4f301789706f409f26ac6264b480903"],
			[200000, mixed, 31302, "b44826587d4b4b8cd043f6b3f977d2cd"],
		];
		for (const [bytes, value, size, checksum] of expected) {
			const block = compressBlock(
				defaultCodec,
				Uint8Array.from({ length: bytes }, (_, i) => value(i)),
			);
			assert.equal(block.length, size, `${bytes} bytes of ${value.name}`);
			assert.equal(Buffer.from(block.subarray(0, 16)).toString("hex"), checksum, `${bytes} bytes of ${value.name}`);
		}
	});
});

describe("Zstandard", () => {
	it("compresses for itself and for Node.js", () => {
		for (const data of samples()) {
			for (const level of [1, 3, 6]) {
				const packed = new Uint8Array(zstdBound(data.length));
				const block = packed.subarray(0, zstdCompressInto(data, 0, data.length, packed, 0, level));
				const stream = transformAll(new ZstdCompressor(level), data);
				for (const frame of [block, stream]) {
					const out = new Uint8Array(data.length);
					assert.equal(zstdDecompressInto(frame, 0, frame.length, out, 0, out.length), data.length);
					assert.ok(same(out, data));
					if (zlib.zstdDecompressSync) assert.ok(same(zlib.zstdDecompressSync(frame), data));
				}
			}
		}
	});

	it("reads what Node.js compressed, in parts too", { skip: !zlib.zstdCompressSync }, () => {
		for (const data of samples()) {
			for (const level of [-5, 1, 7, 19]) {
				const { ZSTD_c_compressionLevel, ZSTD_c_checksumFlag } = zlib.constants;
				const frame = zlib.zstdCompressSync(data, { params: { [ZSTD_c_compressionLevel]: level, [ZSTD_c_checksumFlag]: 1 } });
				const reader = new ZstdDecompressor();
				const parts: Uint8Array[] = [];
				for (let at = 0; at < frame.length; at += 999) parts.push(reader.push(frame.subarray(at, at + 999)));
				assert.ok(same(Buffer.concat([...parts, reader.finish()]), data));
			}
		}
	});
});
