import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { blake3, digest, hmac, md5, sha1, sha224, sha256, sha384, sha512 } from "../../src/common/hash/index.ts";
import { useNodeModules } from "../../src/common/node.ts";

const bytes = Uint8Array.from({ length: 5200 }, (_, i) => i % 251);
const hex = (data: Uint8Array) => Buffer.from(data).toString("hex");

test("digests, with and without the help of Node", () => {
	const kinds = { md5, sha1, sha224, sha256, sha384, sha512 };
	for (const withNode of [true, false]) {
		useNodeModules(withNode);
		for (const [name, kind] of Object.entries(kinds)) {
			for (const length of [0, 1, 55, 56, 63, 64, 111, 112, 127, 128, 129, 255, 256, 1000, 5200]) {
				const data = bytes.subarray(0, length);
				assert.equal(hex(digest(kind, data)), createHash(name).update(data).digest("hex"), `${name} of ${length}`);
			}
			for (const length of [0, 20, 64, 128, 200]) {
				const key = bytes.subarray(7, 7 + length);
				assert.equal(hex(hmac(kind, key, bytes)), createHmac(name, key).update(bytes).digest("hex"));
			}
		}
	}
	useNodeModules(true);
});

test("BLAKE3", () => {
	const expected: [length: number, result: string][] = [
		[0, "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"],
		[1, "2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213"],
		[64, "4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98"],
		[1024, "42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7"],
		[1025, "d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444"],
		[2049, "5f4d72f40d7a5f82b15ca2b2e44b1de3c2ef86c426c95c1af0b6879522563030"],
		[5121, "628bd2cb2004694adaab7bbd778a25df25c47b9d4155a55f8fbd79f2fe154cff"],
	];
	for (const [length, result] of expected) assert.equal(hex(digest(blake3, bytes.subarray(0, length))), result);
});
