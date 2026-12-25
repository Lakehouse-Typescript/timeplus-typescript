import assert from "node:assert/strict";
import { test } from "node:test";
import * as hashes from "../../src/common/hash/index.ts";

const bytes = Uint8Array.from({ length: 1400 }, (_, i) => (i * i * 7 + i) & 255);

/** One hash over the hashes of the first 0, 1, 2 … bytes. */
function overAllLengths(hash: (bytes: Uint8Array, start: number, end: number, out: Int32Array, at: number) => unknown): bigint {
	const all = new hashes.SipHash();
	const out = new Int32Array(4);
	for (let length = 0; length <= bytes.length; length++) {
		const word = hash(bytes, 0, length, out, 0);
		if (typeof word === "number") all.updateU32(word);
		else for (const part of out) all.updateU32(part);
	}
	return all.get64();
}

test("hashes of 0 to 1400 bytes", () => {
	const expected: [hash: Parameters<typeof overAllLengths>[0], value: bigint][] = [
		[hashes.cityHash64Into, 8861932009317406333n],
		[hashes.cityHash128Into, 17433576340882431440n],
		[hashes.farmFingerprint64Into, 980928131305097550n],
		[hashes.farmHash64Into, 13039390803907423255n],
		[hashes.metroHash64Into, 10289679586834816070n],
		[hashes.murmurHash2With32, 7215914302052230540n],
		[hashes.murmurHash2With64Into, 9320647820984573585n],
		[hashes.gccMurmurHashInto, 912459086338021892n],
		[hashes.murmurHash3With32, 6122343190642265257n],
		[hashes.murmurHash3With128Into, 15936199508675776629n],
		[hashes.sipHash128Into, 14829739721478610795n],
		[hashes.wyHash64Into, 11559183656375999527n],
		[hashes.xxHash32, 7557618913342961298n],
		[hashes.xxHash64Into, 13299556089513527971n],
		[hashes.xxh3Into, 11758196507509449288n],
	];
	for (const [hash, value] of expected) assert.equal(overAllLengths(hash), value, hash.name);
});
