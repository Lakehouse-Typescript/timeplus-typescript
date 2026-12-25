/** Compares the hash functions with a running Proton. Arguments pick groups by name; without any, all of them run. */
import "../src/functions/hashing/index.ts";
import { column, constant, FunctionComparer, type Input } from "./functions.ts";
import { pick, random, randomLiterals } from "./random-values.ts";

const comparer = new FunctionComparer(Number(process.env.SHOW ?? 40));
const ROUNDS = Number(process.env.ROUNDS ?? 1);

const anyHashes = [
	..."city_hash64 farm_hash64 farm_fingerprint64 metro_hash64 sip_hash64 sip_hash128 half_md5 xx_hash32 xx_hash64 xxh3".split(" "),
	..."wy_hash64 murmur_hash2_32 murmur_hash2_64 gcc_murmur_hash murmur_hash3_32 murmur_hash3_64 murmur_hash3_128".split(" "),
];
const javaHashes = ["java_hash", "java_hash_utf16_le", "hive_hash"];

const plainTypes = [
	..."bool uint8 uint16 uint32 uint64 uint128 uint256 int8 int16 int32 int64 int128 int256 float32 float64".split(" "),
	..."date date32 datetime datetime64(3) string fixed_string(5) uuid ipv4 ipv6".split(" "),
	...["decimal(9, 2)", "decimal(18, 4)", "decimal(38, 10)", "decimal(60, 5)"],
	"enum8('a' = 1, 'b' = -2)",
	"enum16('x' = 1000, 'y' = -2000)",
];
const nestedTypes = [
	"nullable(int32)",
	"nullable(string)",
	"low_cardinality(string)",
	"array(int32)",
	"array(string)",
	"array(array(uint8))",
	"array(nullable(int32))",
	"array(decimal(9,2))",
	"array(tuple(string, int32))",
	"tuple(int8, string)",
	"tuple(a array(int16), b tuple(uint32, float64))",
	"map(string, uint32)",
	"map(int32, array(string))",
];
const types = [...plainTypes, ...nestedTypes];

function randomColumn(type: string, rows: number): Input {
	const literals = randomLiterals(type, rows);
	// Long integers are only exact as text, and the server cannot read decimals of more than 38 digits.
	if (/^u?int(128|256)$/.test(type))
		return column(
			type,
			literals.map((value) => `'${value}'`),
		);
	if (type === "decimal(60, 5)")
		return column(
			type,
			literals.map((value) => value.replace(/\d+(\d{32}\.)/, "$1")),
		);
	// The server does not read literals of maps here.
	if (type.startsWith("map")) {
		return column(
			type,
			Array.from({ length: rows }, () => {
				const entries = Array.from({ length: random(4) }, (_, i) =>
					type === "map(string, uint32)"
						? `'${i}${pick(["a", "bc", "é"])}', ${random(1e9)}`
						: `${random(100) + i * 100}, ['x', '${random(1000)}']`,
				);
				return `map_cast(${entries.join()})`;
			}),
		);
	}
	return column(type, literals);
}

/** Random bytes as SQL. */
function randomBytes(size: number): string {
	return `unhex('${Array.from({ length: size }, () => random(256).toString(16).padStart(2, "0")).join("")}')`;
}

const constants = [
	"5",
	"-7::int32",
	"'abc'",
	"1.5",
	"[1, 2]",
	"(1, 'a')",
	"to_date('2020-01-01')",
	"123::uint128",
	"1.25::decimal(9,2)",
	"NULL",
];

const groups: Record<string, () => Promise<void>> = {
	async lengths() {
		const texts = Array.from({ length: 150 }, (_, i) => randomBytes(i < 80 ? i : random(1500)));
		for (const name of [...anyHashes, "java_hash", "hive_hash"]) await comparer.compare(name, [column("string", texts)]);
	},
	async one() {
		for (const type of types) for (const name of [...anyHashes, ...javaHashes]) await comparer.compare(name, [randomColumn(type, 20)]);
	},
	async several() {
		for (const name of anyHashes) {
			await comparer.compare(name, []);
			for (let i = 0; i < 12; i++) {
				await comparer.compare(
					name,
					Array.from({ length: 2 + random(3) }, () => randomColumn(pick(types), 10)),
				);
			}
			for (const value of constants) {
				await comparer.compare(name, [constant(value)]);
				await comparer.compare(name, [constant(value), randomColumn(pick(types), 5)]);
				await comparer.compare(name, [randomColumn(pick(types), 5), constant(value)]);
			}
		}
		for (const name of javaHashes) {
			await comparer.compare(name, []);
			await comparer.compare(name, [randomColumn("int32", 2), randomColumn("string", 2)]);
			for (const value of constants) await comparer.compare(name, [constant(value)]);
		}
	},
};

const urls = [
	..."http://example.com/a/b?c=1#d https://x.y/ http://a/ ftp:/x mailto:me http:// http:/// zzz://a/b a://b//c/?/d h2://q/w/e/r/t/y".split(
		" ",
	),
	..."http://example.com https://x.y?z https://x.y#z/ http://a//// 1://a/b/c http://a/b/c/ http://a/b/c// / ? #".split(" "),
	"",
];

const sentences = [
	"The quick brown fox jumps over the lazy dog",
	"the QUICK brown  fox, jumps over the lazy dogs!",
	"What is ClickHouse? ClickHouse is a column-oriented database management system",
	"Быстрая коричневая лиса прыгает через ленивую собаку",
	"漢字かな交じり文 with some latin words 🙂🙂🙂",
	"one two three four five six seven eight nine ten",
];

/** Texts of words and separators, among them short ones and invalid UTF-8. */
function randomSentence(): string {
	const words = Array.from({ length: random(30) }, () =>
		pick(["word", "WORDS", "ab", "Привет", "漢字", "12345", "x", "éèê", "-.-", "\\xff\\xfe", "🙂"]),
	);
	return `'${words.join(pick([" ", ", ", "", "\\xc3"]))}'`;
}

const similar = ["ngram", "word_shingle"].flatMap((pieces) =>
	["sim_hash", "min_hash", "min_hash_arg"].flatMap((kind) =>
		["", "_case_insensitive", "_utf8", "_case_insensitive_utf8"].map((suffix) => `${pieces}_${kind}${suffix}`),
	),
);

Object.assign(groups, {
	async texts() {
		const functions = "md4 md5 sha1 sha224 sha256 sha384 sha512 crc32 crc32_ieee crc64 int_hash32 int_hash64 weak_hash32".split(" ");
		const texts = Array.from({ length: 80 }, (_, i) => randomBytes(i < 40 ? i : random(500)));
		for (const name of functions) {
			// For ipv6, Proton takes the bytes of row 16 * i for row i, and so what lies behind the column.
			for (const type of types) await comparer.compare(name, [randomColumn(type, type === "ipv6" ? 1 : 20)]);
			for (const value of constants) await comparer.compare(name, [constant(value)]);
			if (!name.startsWith("int")) await comparer.compare(name, [column("string", texts)]);
		}
		const quoted = urls.map((url) => `'${url}'`);
		await comparer.compare("url_hash", [column("string", quoted)]);
		for (let level = 0; level < 8; level++) await comparer.compare("url_hash", [column("string", quoted), constant(String(level))]);
		await comparer.compare("url_hash", [randomColumn("uint8", 1)]);
		await comparer.compare("url_hash", [randomColumn("string", 1), constant("'a'")]);
		await comparer.compare("url_hash", [randomColumn("string", 1), randomColumn("uint8", 1)]);
		await comparer.compare("url_hash", [randomColumn("string", 1), constant("true")]);
		await comparer.compare("url_hash", []);
	},
	async hashid() {
		const settings = { allow_experimental_hash_functions: "1" };
		for (const type of ["uint8", "uint16", "uint32", "uint64"]) {
			const ids = randomColumn(type, 30);
			await comparer.compare("hashid", [ids], { settings });
			// No salts with bytes over 127: they make Proton read outside of the text and die.
			for (const salt of ["''", "'salt'", "'a longer salt with spaces'"]) {
				await comparer.compare("hashid", [ids, constant(salt)], { settings });
				for (const length of [0, 1, 7, 20, 100, 255]) {
					await comparer.compare("hashid", [ids, constant(salt), constant(`${length}::uint8`)], { settings });
					for (const alphabet of [
						"abcdefghijklmnop",
						"0123456789abcdefghijklmnopqrstuvwxyz",
						"cfhistuCFHISTU01",
						"ABCDEFGHIJKLMNOPQRSTUVWXYZ-_.!~*",
					]) {
						await comparer.compare("hashid", [ids, constant(salt), constant(`${length}::uint8`), constant(`'${alphabet}'`)], { settings });
					}
				}
			}
		}
		await comparer.compare("hashid", [randomColumn("uint8", 1)]);
		await comparer.compare("hashid", [], { settings });
		await comparer.compare("hashid", [randomColumn("int8", 1)], { settings });
		await comparer.compare("hashid", [randomColumn("uint128", 1)], { settings });
		const one = constant("1::uint8");
		await comparer.compare("hashid", [one, one], { settings });
		await comparer.compare("hashid", [one, constant("'a'"), constant("'a'")], { settings });
		await comparer.compare("hashid", [one, constant("'a'"), one, one], { settings });
		await comparer.compare("hashid", [one, constant("'a'"), one, constant("'abc'")], { settings, ignoreMessages: true });
		await comparer.compare("hashid", [one, constant("'a'"), one, constant("'abc'"), one], { settings });
	},
	async consistent() {
		for (const name of ["jump_consistent_hash", "kostik_consistent_hash", "yandex_consistent_hash"]) {
			for (const type of types) await comparer.compare(name, [randomColumn(type, 20), constant("7")]);
			for (const buckets of ["1", "2", "3", "16", "17", "1000", "32767", "32768", "32769", "2147483647", "2147483648"]) {
				await comparer.compare(name, [randomColumn("uint64", 100), constant(buckets)]);
				await comparer.compare(name, [randomColumn("int32", 20), constant(`${buckets}::int64`)]);
			}
			for (const buckets of ["0", "-1", "1.5", "'a'", "5::uint128", "5::int256", "NULL"]) {
				await comparer.compare(name, [randomColumn("uint64", 3), constant(buckets)]);
			}
			await comparer.compare(name, [randomColumn("uint64", 3), randomColumn("uint8", 3)]);
			await comparer.compare(name, [randomColumn("uint64", 3)]);
		}
	},
	async similar() {
		for (const name of similar) {
			const texts = column("string", [
				...sentences.map((text) => `'${text}'`),
				"''",
				"'abc'",
				"'ab'",
				"'漢字漢'",
				"'漢字漢字'",
				...Array.from({ length: 40 }, randomSentence),
			]);
			await comparer.compare(name, [texts]);
			for (const size of [1, 2, 4, 5, 8, 9, 25]) {
				await comparer.compare(name, [texts, constant(String(size))]);
				if (!name.includes("sim"))
					for (const count of [1, 2, 25]) await comparer.compare(name, [texts, constant(String(size)), constant(String(count))]);
			}
			await comparer.compare(name, []);
			await comparer.compare(name, [randomColumn("uint8", 2)]);
			await comparer.compare(name, [randomColumn("nullable(string)", 10)]);
			const text = randomColumn("string", 1);
			for (const wrong of ["0", "26", "-1", "'a'", "1.5", "true", "5::uint128", "NULL"]) {
				await comparer.compare(name, [text, constant(wrong)]);
				await comparer.compare(name, [text, constant("3"), constant(wrong)]);
			}
			await comparer.compare(name, [text, randomColumn("uint8", 1)]);
			await comparer.compare(name, [text, constant("3"), constant("3"), constant("3")]);
		}
	},
});

const chosen = process.argv.slice(2);
for (let round = 0; round < ROUNDS; round++) {
	for (const [name, run] of Object.entries(groups)) {
		if (chosen.length > 0 && !chosen.includes(name)) continue;
		console.log(name);
		await run();
	}
}
comparer.report();
