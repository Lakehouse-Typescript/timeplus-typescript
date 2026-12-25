import assert from "node:assert/strict";
import { test } from "node:test";
import { bytesToString, decodeUtf8, encodeUtf8, stringToBytes } from "../../src/common/bstr.ts";
import { likeSubstring, matchesLike, QuickRegex, Regex, RegexError, type SyntaxOptions } from "../../src/common/regex/index.ts";

const bytesOf = (text: string) => stringToBytes(encodeUtf8(text));

/** The first match and its groups; undefined for groups that took no part. */
function find(pattern: string, text: string, options: SyntaxOptions = {}): (string | undefined)[] | undefined {
	const regex = new Regex(encodeUtf8(pattern), options);
	const chars = bytesOf(text);
	const slots = new Int32Array(2 * regex.groups + 2);
	if (!regex.find(chars, 0, chars.length, 0, slots)) {
		assert.equal(regex.test(chars, 0, chars.length), false);
		return undefined;
	}
	assert.equal(regex.test(chars, 0, chars.length), true);
	return Array.from({ length: regex.groups + 1 }, (_, i) =>
		slots[2 * i]! < 0 ? undefined : decodeUtf8(bytesToString(chars, slots[2 * i], slots[2 * i + 1])),
	);
}

test("the first of the alternatives wins, and repetitions are greedy", () => {
	assert.deepEqual(find("a|ab", "xab"), ["a"]);
	assert.deepEqual(find("(a|ab)(c|bcd)(d*)", "abcd"), ["abcd", "a", "bcd", ""]);
	assert.deepEqual(find("a*?b", "aab"), ["aab"]);
	assert.deepEqual(find("(a+?)(a*)", "aaa"), ["aaa", "a", "aa"]);
	assert.deepEqual(find("(a{2,3})(a*)", "aaaaa"), ["aaaaa", "aaa", "aa"]);
	assert.deepEqual(find("(x)?a", "a"), ["a", undefined]);
	assert.deepEqual(find("(a|b)*", "abba"), ["abba", "a"]);
	assert.equal(find("b$", "ba"), undefined);
});

test("characters are those of UTF-8", () => {
	assert.deepEqual(find("п.и", "привет"), ["при"]);
	assert.deepEqual(find("[а-в]+", "привет"), ["в"]);
	assert.deepEqual(find("[^a-z]", "aß€"), ["ß"]);
	assert.deepEqual(find("(?i)ПРИВЕТ", "привет"), ["привет"]);
	assert.deepEqual(find("(?i)k", "\u212a"), ["\u212a"]);
	assert.deepEqual(find("\\p{Greek}+", "abγδ"), ["γδ"]);
	assert.deepEqual(find("\\x{1D11E}", "€𝄞"), ["𝄞"]);
	assert.deepEqual(find("\\w+", "éa"), ["a"]);
	const broken = Uint8Array.of(0xff, 0x61);
	assert.equal(new Regex("^.a").test(broken, 0, 2), false);
	assert.equal(new Regex("^\\Ca").test(broken, 0, 2), true);
});

test("lines, words and flags", () => {
	assert.equal(find("a.b", "a\nb"), undefined);
	assert.deepEqual(find("a.b", "a\nb", { dotAll: true }), ["a\nb"]);
	assert.deepEqual(find("(?m)^b$", "a\nb\nc"), ["b"]);
	assert.equal(find("^b$", "a\nb\nc"), undefined);
	assert.deepEqual(find("\\bb\\w", "ab bc"), ["bc"]);
	assert.deepEqual(find("(?i:A)b", "ab"), ["ab"]);
	assert.deepEqual(find("a\\Q.+\\Eb", "a.+b"), ["a.+b"]);
	assert.deepEqual(find("(?U)a+", "aaa"), ["a"]);
	assert.deepEqual(new Regex("(?P<year>\\d+)-(\\d+)").names, ["year", undefined]);
});

test("errors have the texts of RE2", () => {
	const errors: Record<string, string> = {
		"(": "missing ): (",
		")": "unexpected ): )",
		"[a": "missing ]: [a",
		"[z-a]": "invalid character class range: z-a",
		"*a": "no argument for repetition operator: *",
		"a**": "bad repetition operator: **",
		"a{1001}": "invalid repetition size: {1001}",
		"\\8": "invalid escape sequence: \\8",
		"(?=a)": "invalid perl operator: (?=",
		"(?P<a-b>x)": "invalid named capture group: (?P<a-b>",
		"\\pX": "invalid character class range: \\pX",
		"a.\\": "trailing \\",
	};
	for (const [pattern, message] of Object.entries(errors)) {
		assert.throws(
			() => new Regex(pattern),
			(error) => error instanceof RegexError && error.message === message,
			pattern,
		);
	}
});

test("large patterns are refused at the size where RE2 gives up", () => {
	assert.deepEqual(find("\\pL{100}", "й".repeat(120)), ["й".repeat(100)]);
	assert.throws(() => new Regex("\\pL{447}"), /pattern too large - compile failed/);
});

test("patterns that would explode with backtracking are quick", () => {
	const text = bytesOf(`${"a".repeat(20_000)}!`);
	const slots = new Int32Array(4);
	const started = performance.now();
	assert.equal(new Regex("(a*)*b").test(text, 0, text.length), false);
	assert.equal(new Regex("(a|aa)+$").find(text, 0, text.length, 0, slots), false);
	assert.equal(new Regex(`${"a?".repeat(50)}${"a".repeat(50)}`).find(text, 0, text.length, 0, slots), true);
	assert.deepEqual([...slots.subarray(0, 2)], [0, 100]);
	assert.ok(performance.now() - started < 5_000);
});

test("quick expressions begin with a search for a text", () => {
	const regex = new QuickRegex("Hello, (.*)world", { caseless: true });
	const chars = bytesOf("Say: hello, big WORLD");
	const slots = new Int32Array(4);
	assert.equal(regex.find(chars, 0, chars.length, slots), true);
	assert.deepEqual([...slots], [5, 21, 12, 16]);
	assert.throws(() => new QuickRegex("("), /^DbError: OptimizedRegularExpression: cannot compile re2: \(, error: missing \): \(\./);
});

test("patterns of LIKE", () => {
	assert.equal(likeSubstring("%abc%"), "abc");
	assert.equal(likeSubstring("%a\\%c%"), "a%c");
	assert.equal(likeSubstring("%a_c%"), undefined);
	assert.equal(matchesLike("abc", "a%"), true);
	assert.equal(matchesLike("a\nc", "a_c"), true);
	assert.equal(matchesLike("ABC", "a%"), false);
	assert.equal(matchesLike("ABC", "a%", true), true);
	assert.equal(matchesLike("a%", "a\\%"), true);
	assert.equal(matchesLike("ab", "a\\%"), false);
});
