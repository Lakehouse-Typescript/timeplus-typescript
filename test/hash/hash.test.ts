import assert from "node:assert/strict";
import { test } from "node:test";
import { stringToBytes } from "../../src/common/bstr.ts";
import {
	cityHash64,
	cityHash128,
	crc32,
	crc32c,
	crc32Ieee,
	crc64Into,
	intHash32,
	intHash64,
	joinWords,
	SipHash,
	sipHash64,
	sipHash128,
	weakHash,
} from "../../src/common/hash/index.ts";
import { parseType } from "../../src/types/index.ts";

const long = "x".repeat(100);

test("hashes of strings are those of Proton", () => {
	const expected: [text: string, sip: bigint, city: bigint, crc: number, ieee: number, crc64: bigint][] = [
		["", 2202906307356721367n, 11160318154034397263n, 0, 0, 0n],
		["abc", 4596069200710135518n, 4220206313085259313n, 891568578, 3395655888, 14276787454831668577n],
		["hello wo", 650771884038101286n, 9476491121643390926n, 2049794053, 521125740, 10055318697748938770n],
		["hello world", 6266945022561323786n, 12386028635079221413n, 222957957, 1724751977, 13735010184266987985n],
		[long, 17450592314495147654n, 8273723555210364035n, 1577999759, 3347487557, 15600704508257298307n],
	];
	for (const [text, sip, city, crc, ieee, crc64] of expected) {
		const bytes = stringToBytes(text);
		const words = new Int32Array(2);
		crc64Into(bytes, 0, bytes.length, words, 0);
		assert.equal(sipHash64(bytes), sip);
		assert.equal(cityHash64(bytes), city);
		assert.equal(crc32(bytes), crc);
		assert.equal(crc32Ieee(bytes), ieee);
		assert.equal(joinWords(words[0]!, words[1]!), crc64);
	}
	assert.equal(crc32c(stringToBytes("123456789")), 0xe3069283);
	assert.equal(sipHash128(stringToBytes("abc")).toString(16), "53a3124ce5655a686c6b96daa215b4b6");
});

test("cityHash128 of all lengths", () => {
	const bytes = Uint8Array.from({ length: 400 }, (_, i) => (i * 7) & 255);
	const all = new SipHash();
	for (let length = 0; length <= bytes.length; length++) all.updateText(cityHash128(bytes.subarray(0, length)).toString(16));
	assert.equal(all.get64(), 13145292205967224891n);
});

test("a hash in parts is the hash of the whole", () => {
	const bytes = Uint8Array.from({ length: 100 }, (_, i) => i);
	for (let step = 1; step < 20; step++) {
		const hash = new SipHash();
		for (let i = 0; i < bytes.length; i += step) hash.update(bytes, i, Math.min(i + step, bytes.length));
		assert.equal(hash.get64(), sipHash64(bytes));
	}
});

test("hashes of numbers", () => {
	assert.equal(intHash32(12345678901234567890n, 0x75d9543de018bf45n), 231879515);
	assert.equal(intHash64(12345678901234567890n ^ 0x4cf2d2baae6da887n), 16053160066607574556n);
});

test("weak hashes of columns", () => {
	const expected: [type: string, value: never, hash: number][] = [
		["string", "abc", 371013350],
		["string", "hello world", 3972263927],
	] as never;
	for (const [type, value, hash] of expected) assert.equal(weakHash(parseType(type).columnOf([value]))[0], hash, type);
});
