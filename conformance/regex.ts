/** Compares regular expressions with those of a real Proton: `node conformance/regex.ts [number of random patterns] [seed]`. */
import { bytesToString, decodeUtf8, encodeUtf8, stringToBytes } from "../src/common/bstr.ts";
import { Regex, RegexError } from "../src/common/regex/index.ts";
import { reference } from "./reference.ts";

const [count = "2000", seed = "1"] = process.argv.slice(2);
let state = Number(seed) * 2654435761;
const random = (n: number): number => {
	state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
	return Math.floor(((state ^ (state >>> 13)) >>> 0) / 4294967296 / (1 / n)) % n;
};
const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;

const letters = [
	"a",
	"b",
	"ab",
	"k",
	"S",
	"é",
	"€",
	"ſ",
	"K",
	"_",
	" ",
	"-",
	"\n",
	"0",
	"x",
	"𝄞",
	"\\.",
	"\\n",
	"\\x{e9}",
	"\\x61",
	"\\141",
];
const classes =
	". \\d \\w \\s \\D \\W \\S \\C [ab] [^a] [a-c] [^a-c\\n] [é€] [^é] [[:alpha:]] [[:^alpha:]] [\\d-] [\\W] [^\\w] \\pL \\PL \\p{Lu} \\p{Greek} \\p{^Lu} [\\pN_] []a] [^]a] [a\\-b] [k] [^k] [\\x{0}-\\x{10ffff}] [é-𝄞]".split(
		" ",
	);
const places = ["^", "$", "\\b", "\\B", "\\A", "\\z", "(?m:^)", "(?m:$)"];
const repeats = ["*", "+", "?", "*?", "+?", "??", "{2}", "{0,2}", "{1,}", "{2,3}?", "{0}", "{0,}?", "{,2}"];
const opened = ["(", "(", "(", "(?:", "(?i:", "(?s:", "(?m:", "(?U:", "(?P<n>", "(?i-s:", "(?-i:"];
const flags = ["(?i)", "(?s)", "(?m)", "(?U)", "(?im)", "(?-s)"];
const broken = ["(", ")", "[", "*", "\\", "{2}", "(?", "[b-a]", "\\p{Foo}", "\\8", "a**", "(?P<a", "(?=a)", "\\x{", "[[:foo:]]"];

function makePattern(depth: number): string {
	const branch = (): string => {
		let text = "";
		for (let i = random(4); i >= 0; i--) {
			const kind = random(20);
			let atom: string;
			if (kind < 7) atom = pick(letters);
			else if (kind < 11) atom = pick(classes);
			else if (kind < 13) atom = pick(places);
			else if (kind < 14) atom = pick(flags);
			else if (kind < 15 && random(8) === 0) atom = pick(broken);
			else atom = depth > 0 ? `${pick(opened)}${makePattern(depth - 1)})` : pick(letters);
			text += atom;
			if (random(3) === 0) text += pick(repeats);
		}
		return text;
	};
	let text = branch();
	while (random(4) === 0) text += `|${random(6) === 0 ? "" : branch()}`;
	return text;
}

const pieces = [
	"a",
	"b",
	"ab",
	"aab",
	"k",
	"K",
	"s",
	"S",
	"é",
	"É",
	"€",
	"K",
	"ſ",
	"_",
	" ",
	"-",
	"\n",
	"0",
	"x",
	"𝄞",
	"α",
	"Ω",
	"\0",
	".",
];
/** Texts as byte strings, some of which are not UTF-8. */
const makeText = (): string => {
	let text = "";
	for (let i = random(12); i > 0; i--) text += random(12) === 0 ? String.fromCharCode(128 + random(128)) : encodeUtf8(pick(pieces));
	return text;
};

/** What `replace_regexp_all` does, with nothing but the class that is compared here. */
function replaceAll(regex: Regex, text: string, groups: number): string {
	const chars = stringToBytes(text);
	const slots = new Int32Array(2 * (groups + 1));
	let result = "";
	let copied = 0;
	for (let at = 0; at < chars.length; ) {
		if (!regex.find(chars, 0, chars.length, at, slots)) break;
		const [start, end] = [slots[0]!, slots[1]!];
		result += `${text.slice(copied, start)}<`;
		for (let group = 0; group <= groups; group++) result += `${text.slice(slots[2 * group]!, slots[2 * group + 1]!)}|`;
		result += ">";
		copied = end;
		at = end === start ? end + 1 : end;
	}
	return result + text.slice(copied);
}

const literal = (text: string) => `'${text.replace(/[\\']/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\0", "\\0")}'`;
let different = 0;
let failed = 0;

async function check(pattern: string): Promise<void> {
	let ours: string;
	let groups = 0;
	const texts = Array.from({ length: 12 }, makeText);
	try {
		const regex = new Regex(encodeUtf8(pattern));
		groups = Math.min(regex.groups, 9);
		ours = texts.map((text) => replaceAll(regex, text, groups)).join("\u0001");
	} catch (error) {
		if (!(error instanceof RegexError)) throw error;
		ours = decodeUtf8(error.message);
	}
	const replacement = `<${Array.from({ length: groups + 1 }, (_, i) => `\\${i}|`).join("")}>`;
	const hexed = texts.map((text) => `unhex('${Buffer.from(text, "latin1").toString("hex")}')`).join(", ");
	const sql = `SELECT array_string_concat(array_map(x -> replace_regexp_all(x, ${literal(pattern)}, ${literal(replacement)}), [${hexed}]), '\\x01')`;
	const { text, bytes, code } = await reference(sql, "TabSeparatedRaw");
	const theirs = code
		? (/valid re2 pattern: (.*?)(?::? [Ww]hile executing|\. \(BAD_ARG)/s.exec(text)?.[1] ?? text)
		: bytesToString(bytes).slice(0, -1);
	if (code) failed++;
	if (ours === theirs) return;
	if (different++ >= 15) return;
	console.log(JSON.stringify(pattern));
	if (code) console.log(`    here:   ${ours}\n    Proton: ${theirs}`);
	const [a, b] = [ours.split("\u0001"), theirs.split("\u0001")];
	if (!code) {
		for (const [i, text] of texts.entries()) {
			if (a[i] !== b[i])
				console.log(`  ${JSON.stringify(decodeUtf8(text))}\n    here:   ${JSON.stringify(a[i])}\n    Proton: ${JSON.stringify(b[i])}`);
		}
	}
}

const patterns = Array.from({ length: Number(count) }, () => makePattern(3));
for (let i = 0; i < patterns.length; i += 32) await Promise.all(patterns.slice(i, i + 32).map(check));
console.log(`${patterns.length - different} of ${patterns.length} patterns match the same, ${failed} are wrong in both`);
