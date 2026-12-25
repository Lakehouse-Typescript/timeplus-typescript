/**
 * Writes src/common/regex/unicode-data.ts: the groups of characters that regular expressions know by name (`\p{Greek}`), and letters that are the
 * same without regard to case. Needs a running Proton: `node --experimental-strip-types scripts/generate-regex-data.ts`.
 */
import { writeFileSync } from "node:fs";
import { reference } from "../conformance/reference.ts";

const LAST = 0x10ffff;
const categories = "Any C Cc Cf Cn Co Cs L Ll Lm Lo Lt Lu M Mc Me Mn N Nd Nl No P Pc Pd Pe Pf Pi Po Ps S Sc Sk Sm So Z Zl Zp Zs".split(" ");
const scripts =
	"Adlam Ahom Anatolian_Hieroglyphs Arabic Armenian Avestan Balinese Bamum Bassa_Vah Batak Bengali Bhaiksuki Bopomofo Brahmi Braille Buginese Buhid Canadian_Aboriginal Carian Caucasian_Albanian Chakma Cham Cherokee Chorasmian Common Coptic Cuneiform Cypriot Cypro_Minoan Cyrillic Deseret Devanagari Dives_Akuru Dogra Duployan Egyptian_Hieroglyphs Elbasan Elymaic Ethiopic Garay Georgian Glagolitic Gothic Grantha Greek Gujarati Gunjala_Gondi Gurmukhi Gurung_Khema Han Hangul Hanifi_Rohingya Hanunoo Hatran Hebrew Hiragana Imperial_Aramaic Inherited Inscriptional_Pahlavi Inscriptional_Parthian Javanese Kaithi Kannada Katakana Kawi Kayah_Li Kharoshthi Khitan_Small_Script Khmer Khojki Khudawadi Kirat_Rai Lao Latin Lepcha Limbu Linear_A Linear_B Lisu Lycian Lydian Mahajani Makasar Malayalam Mandaic Manichaean Marchen Masaram_Gondi Medefaidrin Meetei_Mayek Mende_Kikakui Meroitic_Cursive Meroitic_Hieroglyphs Miao Modi Mongolian Mro Multani Myanmar Nabataean Nag_Mundari Nandinagari New_Tai_Lue Newa Nko Nushu Nyiakeng_Puachue_Hmong Ogham Ol_Chiki Ol_Onal Old_Hungarian Old_Italic Old_North_Arabian Old_Permic Old_Persian Old_Sogdian Old_South_Arabian Old_Turkic Old_Uyghur Oriya Osage Osmanya Pahawh_Hmong Palmyrene Pau_Cin_Hau Phags_Pa Phoenician Psalter_Pahlavi Rejang Runic Samaritan Saurashtra Sharada Shavian Siddham SignWriting Sinhala Sogdian Sora_Sompeng Soyombo Sundanese Sunuwar Syloti_Nagri Syriac Tagalog Tagbanwa Tai_Le Tai_Tham Tai_Viet Takri Tamil Tangsa Tangut Telugu Thaana Thai Tibetan Tifinagh Tirhuta Todhri Toto Tulu_Tigalari Ugaritic Vai Vithkuqi Wancho Warang_Citi Yezidi Yi Zanabazar_Square".split(
		" ",
	);

/** The bytes of a character in UTF-8, as SQL over a column `n`; surrogates have them too. */
const bytesOf = (n: string) =>
	`multi_if(${n} < 128, char(${n}), ${n} < 2048, char(192 + bit_shift_right(${n}, 6), 128 + bit_and(${n}, 63)), ` +
	`${n} < 65536, char(224 + bit_shift_right(${n}, 12), 128 + bit_and(bit_shift_right(${n}, 6), 63), 128 + bit_and(${n}, 63)), ` +
	`char(240 + bit_shift_right(${n}, 18), 128 + bit_and(bit_shift_right(${n}, 12), 63), 128 + bit_and(bit_shift_right(${n}, 6), 63), 128 + bit_and(${n}, 63)))`;

async function ask(sql: string): Promise<string[]> {
	const { text, code } = await reference(sql, "TabSeparatedRaw", {});
	if (code) throw new Error(text);
	return text.trim().split("\n").filter(Boolean);
}

/** The runs of a group: at each change from a character to the next one a run starts or ends. */
async function readGroup(name: string): Promise<number[] | undefined> {
	const pattern = `^\\\\p{${name}}$`;
	try {
		await ask(`SELECT match('a', '${pattern}')`);
	} catch {
		return undefined;
	}
	const matches = (n: string) => `match(${bytesOf(n)}, '${pattern}')`;
	const changes = await ask(
		`SELECT number FROM numbers(${LAST + 1}) WHERE ${matches("number")} != (number > 0 AND ${matches("to_uint32(number - (number > 0))")}) ORDER BY number`,
	);
	const starts = changes.map(Number);
	if (starts.length % 2) starts.push(LAST + 1);
	return starts.map((code, i) => (i % 2 ? code - 1 : code));
}

const digits = (number: number) => number.toString(36);

function encodeRanges(ranges: readonly number[]): string {
	const runs: string[] = [];
	let at = 0;
	for (let i = 0; i < ranges.length; i += 2) {
		const more = ranges[i + 1]! - ranges[i]!;
		runs.push(digits(ranges[i]! - at) + (more ? `,${digits(more)}` : ""));
		at = ranges[i + 1]!;
	}
	return runs.join(" ");
}

/** Forms of one letter as JavaScript knows them; what Proton thinks of each pair is checked. */
async function readFolded(): Promise<number[][]> {
	const forms = new Map<number, Set<number>>();
	for (let code = 0; code <= LAST; code++) {
		if (code >= 0xd800 && code <= 0xdfff) continue;
		const text = String.fromCodePoint(code);
		const found = new Set([code]);
		for (const other of [text.toLowerCase(), text.toUpperCase(), text.toLowerCase().toUpperCase(), text.toUpperCase().toLowerCase()]) {
			if ([...other].length === 1) found.add(other.codePointAt(0)!);
		}
		if (found.size === 1) continue;
		// All that belong together share one set.
		const all = new Set([...found].flatMap((one) => [one, ...(forms.get(one) ?? [])]));
		for (const one of all) forms.set(one, all);
	}
	const pairs = [...forms].flatMap(([code, others]) =>
		[...others].filter((other) => other !== code).map((other) => [code, other] as const),
	);
	const good = new Map<number, Set<number>>();
	for (let i = 0; i < pairs.length; i += 500) {
		const part = pairs.slice(i, i + 500);
		const answers = await ask(
			`SELECT match(p.1, p.2) FROM (SELECT array_join([${part
				.map(([code, other]) => `('${String.fromCodePoint(code)}', '(?i)^\\\\x{${other.toString(16)}}$')`)
				.join(", ")}]) AS p)`,
		);
		for (const [k, [code, other]] of part.entries()) {
			if (answers[k] !== "true") continue;
			const set = good.get(code) ?? new Set([code]);
			good.set(code, set.add(other));
		}
	}
	const seen = new Set<number>();
	const groups: number[][] = [];
	for (const [code, others] of [...good].sort((a, b) => a[0] - b[0])) {
		if (seen.has(code)) continue;
		for (const other of others) seen.add(other);
		groups.push([...others].sort((a, b) => a - b));
	}
	return groups;
}

/** Runs of letters one or two apart whose other forms have the same distances: distance from the run before, number, step, distances. */
function encodeFolded(groups: readonly number[][]): string {
	const shape = ([first, ...others]: readonly number[]) => others.map((other) => digits(other - first!)).join(",");
	const byFirst = new Map(groups.map((group) => [group[0]!, shape(group)]));
	const runs: string[] = [];
	const used = new Set<number>();
	let at = 0;
	for (const [first, others] of byFirst) {
		if (used.has(first)) continue;
		const count = (step: number) => {
			let n = 1;
			while (byFirst.get(first + n * step) === others && !used.has(first + n * step)) n++;
			return n;
		};
		const step = count(1) >= count(2) ? 1 : 2;
		const number = count(step);
		for (let i = 0; i < number; i++) used.add(first + i * step);
		runs.push(`${digits(first - at)},${digits(number)},${step},${others}`);
		at = first;
	}
	return runs.join(" ");
}

const lines: string[] = [];
for (const name of [...categories, ...scripts]) {
	const ranges = await readGroup(name);
	if (!ranges) console.log(`no group ${name}`);
	else lines.push(`\t${name}: "${encodeRanges(ranges)}",`);
}
const folded = await readFolded();
writeFileSync(
	new URL("../src/common/regex/unicode-data.ts", import.meta.url),
	`/** Made by scripts/generate-regex-data.ts. All numbers are in base 36. */

/** Groups of characters: for each run the distance from the end of the one before, and how many characters follow the first. */
export const unicodeGroups: Readonly<Record<string, string>> = {
${lines.join("\n")}
};

/**
 * Letters that are the same without regard to case. Each run has the distance of its first letter from that of the run before, the number of
 * letters, the step from one to the next, and how far the other forms are from each.
 */
export const foldedLetters =
	"${encodeFolded(folded)}";
`,
);
console.log(lines.length, "groups,", folded.length, "letters");
