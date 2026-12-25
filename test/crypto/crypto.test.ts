import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { aesDecrypt, aesEncrypt, gcmDecrypt, gcmEncrypt, gcmSivDecrypt, gcmSivEncrypt } from "../../src/common/crypto/index.ts";
import { useNodeModules } from "../../src/common/node.ts";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const unhex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "hex"));
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const text = bytes("hello world, 1234 and more");
const iv = bytes("0123456789abcdef");

/** What `encrypt` of Proton gives with a key of 128 bits, without an iv and with one. */
const modes = {
	ecb: ["55173987ab02a438bca60538ebabf511ccfa38b4277b8434e92ff94316c2582b"],
	cbc: [
		"55173987ab02a438bca60538ebabf511c5f774c9f21e75fde3e4a878d68d9e92",
		"0063e5be66328bc67ec2b87d7f458fef2f4d12b3fc92cc1ea1f34733b3bb1567",
	],
	cfb: ["9d00124be22a8db8ba24dd49a9bd03ec180026d6474368b329e1", "1c1a4e3c4ca1d4940cdcaf6eeb6e5421b7754001c5030ccf78fb"],
	cfb1: ["f46941e013fa699796cd83f9832753fa033aa0fd22136ffc69a9", "5d015b74f40799784be408729c1a1f4911560b47b969dca90765"],
	cfb8: ["9d8e16368affdeb5d9af59393aa0e528d2f9d6022d9a9769ad2a", "1cb11a3fd6b7c5055febfd8e5a9120f6e2ddc360c16e4bba936a"],
	ofb: ["9d00124be22a8db8ba24dd49a9bd03ec5cd5350e8c7c9f874d4d", "1c1a4e3c4ca1d4940cdcaf6eeb6e542198bcf5f2168e2fc22ade"],
	ctr: ["9d00124be22a8db8ba24dd49a9bd03ec4cfc29f35689a5ce40de", "1c1a4e3c4ca1d4940cdcaf6eeb6e5421ee7a445da9bd6123e20d"],
} as const;

/** Text of all sizes to compare our code with that of Node.js. */
const long = Uint8Array.from({ length: 5003 }, (_, i) => (i * i) >> 3);

describe("AES", () => {
	afterEach(() => useNodeModules(true));

	it("encrypts like Proton in all modes", () => {
		const key = bytes("abcdefghijklmnop");
		for (const [mode, results] of Object.entries(modes) as [keyof typeof modes, readonly string[]][]) {
			for (const [i, result] of results.entries()) {
				const encrypted = aesEncrypt(mode, key, text, i === 0 ? undefined : iv);
				assert.equal(hex(encrypted), result, mode);
				assert.equal(hex(aesDecrypt(mode, key, encrypted, i === 0 ? undefined : iv) as Uint8Array), hex(text));
			}
		}
		assert.equal(aesDecrypt("ecb", key, text), "wrong final block length");
		assert.equal(aesDecrypt("cbc", key, iv), "bad decrypt");
	});

	it("gives the same with and without Node.js", () => {
		for (const size of [16, 24, 32]) {
			const key = long.subarray(100, 100 + size);
			const results = [true, false].map((node) => {
				useNodeModules(node);
				const gcm = gcmEncrypt(key, iv, long, text);
				assert.equal(hex(gcmDecrypt(key, iv, gcm, text)!), hex(long));
				assert.equal(gcmDecrypt(key, iv, gcm), undefined);
				const others = (["ecb", "cbc", "cfb", "cfb8", "ofb", "ctr"] as const).map((mode) => aesEncrypt(mode, key, long, iv));
				if (size !== 24) others.push(gcmSivEncrypt(key, iv.subarray(0, 12), long, text));
				return [gcm, ...others].map(hex);
			});
			assert.deepEqual(results[0], results[1]);
		}
	});

	it("protects texts in the modes with a tag", () => {
		const key = bytes("abcdefghijklmnop");
		assert.equal(
			hex(gcmEncrypt(key, iv.subarray(0, 12), text)),
			"c4daf807dcf7a577b5fb31b7cb908fa40cb1dee23b3a4edd26fda4bf4d782a6461d6c47e4b606261911e",
		);
		assert.equal(hex(gcmEncrypt(key, bytes("0123456789abcdef0123"), bytes("x"), bytes("aad"))), "648ee158af46d73d1fc7fb1c1bab2f3fff");
		// The examples of RFC 8452.
		const nonce = unhex("030000000000000000000000");
		const examples: [key: string, nonce: Uint8Array, text: string, result: string][] = [
			["01000000000000000000000000000000", nonce, "0100000000000000", "b5d839330ac7b786578782fff6013b815b287c22493a364c"],
			[`01${"00".repeat(31)}`, nonce, "0100000000000000", "c2ef328e5c71c83b843122130f7364b761e0b97427e3df28"],
			[
				"00".repeat(32),
				new Uint8Array(12),
				"000000000000000000000000000000004db923dc793ee6497c76dcc03a98e108",
				"f3f80f2cf0cb2dd9c5984fcda908456cc537703b5ba70324a6793a7bf218d3eaffffffff000000000000000000000000",
			],
		];
		for (const [sivKey, sivNonce, plain, result] of examples) {
			const encrypted = gcmSivEncrypt(unhex(sivKey), sivNonce, unhex(plain));
			assert.equal(hex(encrypted), result);
			assert.equal(hex(gcmSivDecrypt(unhex(sivKey), sivNonce, encrypted)!), plain);
			encrypted[3]! ^= 1;
			assert.equal(gcmSivDecrypt(unhex(sivKey), sivNonce, encrypted), undefined);
		}
	});
});
