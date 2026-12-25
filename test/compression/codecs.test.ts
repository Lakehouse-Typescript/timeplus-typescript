import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	BlockCompressor,
	BlockDecompressor,
	checkCodec,
	codecOf,
	compressBlock,
	configureEncryption,
	decompressBlock,
	transformAll,
} from "../../src/common/compression/index.ts";
import { formatNode, parseExpression } from "../../src/parser/index.ts";
import { parseType } from "../../src/types/index.ts";

const Values = {
	uint8: Uint8Array,
	uint16: Uint16Array,
	int16: Int16Array,
	int32: Int32Array,
	uint32: Uint32Array,
	uint64: BigUint64Array,
	int64: BigInt64Array,
	float64: Float64Array,
};

/** Columns as Proton stored them: type, codec, number of values, how the values are made, the bytes, and if our output has to be the same. */
const files: [keyof typeof Values, string, number, (n: number) => number, string, boolean][] = [
	["uint32", "NONE", 3, (n) => n * 7, "52341cc2ffb629d45611d87aa528f52702150000000c00000000000000070000000e000000", true],
	[
		"int16",
		"Delta, LZ4",
		40,
		(n) => n * 7 - 9,
		"cf3ec50bf2d2005a696869de531aea7b912f0000005000000002928282230000005b000000ff00925b000000500000000200f7ff0700020034500007000700",
		false,
	],
	[
		"uint64",
		"DoubleDelta",
		12,
		(n) => n * n * n * 1000003,
		"5a92b3c8d878f04303d7ad4f5e0634c9944e0000006000000008000c000000000000000000000043420f0000000000f002dc6c8f802dc6c8fc0225516be016e3647f00e4" +
			"e1ecf8089545afc0501bdfbe02dc6c8ff019bfd10f80e4e1ecc0",
		true,
	],
	[
		"int32",
		"DoubleDelta",
		12,
		(n) => n * n * (n % 2 === 0 ? 1000 : -1000),
		"2c0435a51f2ecd823c2e243b6b1f6d4694460000003000000004000c0000000000000018fcfffff00000bb7fa0001193fc000128dfe800101cff0000c737fa0008e93fc0" +
			"0060adfe8003efcff00027cb7fa0018893c0",
		true,
	],
	[
		"float64",
		"Gorilla",
		12,
		(n) => n / 4,
		"d1585cdb64411115dc62bcd6174e6391952d0000006000000008000c0000000000000000000000c215fec01e601e582f340f301738237fff9c079a0b90",
		true,
	],
	[
		"uint8",
		"Gorilla",
		12,
		(n) => (n * 5) % 11,
		"4632837dc42a9dddf908a0c544321572951a0000000c00000001000c00000000e9de27dd6d55d52cd3cc",
		true,
	],
	[
		"int64",
		"T64",
		9,
		(n) => n * 100 - 300,
		`1aeb3ea6d331e8426a6f2fa15c53a019936a0000004800000009d4fefffffffffffff401000000000000d4389c0064c82c90f4${"00".repeat(55)}c601000000000000` +
			"0700000000000000",
		true,
	],
	[
		"uint32",
		"T64('bit')",
		9,
		(n) => n + 1000000,
		"8f003c384d5069bd2347422a1b2a89f6933a000000240000008340420f000000000048420f0000000000aa00000000000000cc00000000000000f00000000000000000" +
			"01000000000000",
		true,
	],
	[
		"uint32",
		"LZ4",
		60,
		(n) => n % 10,
		"bc3fbba5f8eeb582a9d2724e3576ea3d823c000000f0000000f0160000000001000000020000000300000004000000050000000600000007000000080000000925000f28" +
			"00af500009000000",
		false,
	],
	[
		"uint32",
		"ZSTD",
		60,
		(n) => (n % 10) * 1001,
		"2fa4a23303d59de8a1046819e688f5a09043000000f000000028b52ffd20f08d0100740200000000e9030000d2070000bb0b0000a40f00008d130000761700005f1b0000" +
			"481f00003123000200c1a508bc054f",
		false,
	],
	[
		"uint16",
		"Delta, ZSTD(5)",
		60,
		(n) => n * n,
		"bb99b24fd11f1140066d3e99363b85da917c0000007800000002929090700000008300000028b52ffd2083f502003288161920dd66004c034cc824914c12c924914c12c9" +
			"24914c12da90297573716f6d6b69676563615f5d5b59575553514f4d4b49474543413f3d3b39373533312f2d2b29272523211f1d1b19171513110f0d0b09070503bf03" +
			"be3baf1700",
		false,
	],
];

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const unhex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "hex"));

const codec = (text: string, type?: string) => codecOf(parseExpression(`CODEC(${text})`), type ? { type: parseType(type) } : {});

/** 2000 numbers, some of them the same as the one before. */
const numbers = new Uint8Array(Uint32Array.from({ length: 2000 }, (_, i) => (i % 3 === 0 ? i * i : 17)).buffer);

describe("codecs of columns", () => {
	it("reads and writes the files of Proton", () => {
		for (const [type, text, count, value, block, same] of files) {
			const values = Array.from({ length: count }, (_, i) => value(i));
			const data = new Uint8Array(
				type === "uint64" || type === "int64" ? Values[type].from(values.map(BigInt)).buffer : Values[type].from(values).buffer,
			);
			assert.equal(hex(decompressBlock(unhex(block))), hex(data), `${type} ${text}`);
			const packed = compressBlock(codec(text, type), data);
			if (same) assert.equal(hex(packed), block, `${type} ${text}`);
			else assert.equal(hex(decompressBlock(packed)), hex(data), `${type} ${text}`);
		}
	});

	it("fills in arguments and refuses what makes no sense", () => {
		const cases: [type: string, codec: string, result: string][] = [
			["uint32", "Delta, LZ4HC", "CODEC(Delta(4), LZ4HC(0))"],
			["nullable(datetime64(3))", "Delta, ZSTD", "CODEC(Delta(8), ZSTD(1))"],
			["tuple(uint32, uint64)", "Delta, LZ4", "CODEC(Delta, LZ4)"],
			["bool", "T64", "CODEC(T64)"],
			["dynamic", "Delta, Default", "CODEC(Delta(0), Default)"],
			["uint32", "lz4", "Unknown codec family: lz4"],
			["uint32", "ZSTD(30)", "ZSTD codec can't have level more than 22, given 30"],
			["string", "Gorilla", "Codec Gorilla is not applicable for string because the data type is not of fixed size"],
			["uint128", "Gorilla", "Codec Delta is only applicable for data types of size 1, 2, 4, 8 bytes. Given type uint128"],
			[
				"uint32",
				"LZ4, Delta",
				"The combination of compression codecs LZ4, Delta(4) is meaningless, because it does not make sense to apply any transformations after generic compression algorithm. (Note: you can enable setting 'allow_suspicious_codecs' to skip this check).",
			],
		];
		for (const [type, text, result] of cases) {
			let ours: string;
			try {
				ours = formatNode(checkCodec(parseExpression(`CODEC(${text})`), parseType(type)));
			} catch (error) {
				ours = (error as Error).message;
			}
			assert.equal(ours, result);
		}
	});

	it("encrypts with the keys of the configuration", () => {
		assert.throws(() => compressBlock(codec("AES_128_GCM_SIV"), numbers), /Empty params in CompressionCodecEncrypted configuration/);
		configureEncryption({
			aes_128_gcm_siv: { keys: [{ keyHex: "00112233445566778899aabbccddeeff" }] },
			aes_256_gcm_siv: { keys: [{ id: 300, key: new Uint8Array(32).fill(7) }], currentKeyId: 300, nonce: new Uint8Array(12).fill(1) },
		});
		for (const [name, extra] of [
			["AES_128_GCM_SIV", 2],
			["AES_256_GCM_SIV", 15],
		] as const) {
			const block = compressBlock(codec(name), numbers);
			assert.equal(block.length, 25 + extra + numbers.length + 16);
			assert.equal(hex(decompressBlock(block)), hex(numbers));
			block[60]! ^= 1;
			assert.throws(() => decompressBlock(block, 0, { skipChecksum: true }));
		}
	});
});

describe("compressed blocks", () => {
	it("cuts and reads data in parts", () => {
		for (const text of ["LZ4", "ZSTD(3)", "NONE", "Delta(4), LZ4"]) {
			const compressor = new BlockCompressor(codec(text), 3000);
			const packed = Buffer.concat([
				compressor.push(numbers.subarray(0, 100)),
				compressor.push(numbers.subarray(100)),
				compressor.finish(),
			]);
			assert.equal(compressor.compressedSize, packed.length);
			assert.equal(hex(transformAll(new BlockDecompressor(), packed)), hex(numbers));
			const reader = new BlockDecompressor();
			const parts: Uint8Array[] = [];
			for (let at = 0; at < packed.length; at += 77) parts.push(reader.push(packed.subarray(at, at + 77)));
			assert.equal(hex(Buffer.concat([...parts, reader.finish()])), hex(numbers));
		}
	});

	it("says what is wrong with a block", () => {
		const block = compressBlock(codec("LZ4"), numbers.subarray(0, 100));
		const change = (at: number, bits: number): Uint8Array => {
			const changed = block.slice();
			changed[at]! ^= bits;
			return changed;
		};
		assert.throws(
			() => decompressBlock(change(40, 4)),
			/mismatch is caused by single bit flip in data block at byte 24, bit 2\. This is most/,
		);
		assert.throws(() => decompressBlock(change(3, 16)), /mismatch is caused by single bit flip in checksum\. This is most/);
		assert.throws(
			() => decompressBlock(change(3, 17)),
			/^DbError: Checksum doesn't match: corrupted data\. Reference: [0-9a-f]{32}\. Actual: [0-9a-f]{32}\. Size of compressed block: \d+$/,
		);
		assert.throws(() => decompressBlock(change(16, 1)), /Unknown codec family code: 131/);
		assert.throws(() => decompressBlock(block, 0, { method: 0x90 }), /given method byte 0x82, previous method byte 0x90/);
	});
});
