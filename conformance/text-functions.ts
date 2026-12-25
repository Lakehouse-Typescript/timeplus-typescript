/** Compares functions of texts with a real Proton: `node conformance/text-functions.ts [group…]`. */
import { compareQueries } from "./compare.ts";

/** Texts as SQL: short, long, not ASCII, not UTF-8, with zero bytes. */
const texts = [
	"''",
	"'a'",
	"'abc'",
	"'Hello, World!'",
	"'  two  words '",
	"'привет, МИР'",
	"'ß€𝄞ab€'",
	"'a\\0b\\0'",
	"unhex('ff61fe')",
	"unhex('61e282')",
	"unhex('e28261f09d84')",
	"'aAaAbBbB aaAA the quick brown fox jumps over the lazy dog'",
];
const numbers = [
	"0",
	"1",
	"2",
	"3",
	"5",
	"100",
	"-1",
	"-2",
	"-3",
	"-100",
	"18446744073709551615",
	"9223372036854775807",
	"-9223372036854775808",
	"2.9",
	"true",
];

/** Calls with every argument as a constant, and with some as columns. */
function calls(name: string, args: readonly string[]): string[] {
	const plain = `SELECT ${name}(${args.join(", ")}) AS x`;
	const columns = `SELECT ${name}(${args.map((arg) => `materialize(${arg})`).join(", ")}) AS x FROM numbers(2)`;
	const mixed = args.map((_, i) => `SELECT ${name}(${args.map((arg, k) => (k === i ? `materialize(${arg})` : arg)).join(", ")}) AS x`);
	return args.length > 1 ? [plain, columns, ...mixed] : [plain, columns];
}

/** All ways to take one from each list. */
function choices(...lists: readonly (readonly string[])[]): string[][] {
	return lists.reduce<string[][]>((found, list) => found.flatMap((head) => list.map((item) => [...head, item])), [[]]);
}

const hexed = (queries: readonly string[]) => queries.map((sql) => sql.replace(/ AS x\b/, " AS y, hex(y) AS x"));
const hexedMap = (queries: readonly string[]) =>
	queries.map((sql) => sql.replace(/ AS x\b/, " AS y, array_map(z -> hex(z), map_keys(y)), array_map(z -> hex(z), map_values(y)) AS x"));
const kinds = [
	"to_fixed_string('abc', 4)",
	"to_low_cardinality('abc')",
	"NULL",
	"to_nullable('abc')",
	"1",
	"1.5",
	"[1, 2]",
	"['a']",
	"map_cast('a', 1)",
	"(1, 2)",
	"to_uuid('61f0c404-5cb3-11e7-907b-a6006ad3dba0')",
	"to_ipv4('1.2.3.4')",
	"to_ipv6('::1')",
	"to_date('2020-01-01')",
	"to_datetime64('2020-01-01 00:00:00', 3, 'UTC')",
	"1::decimal64(2)",
	"'abc'::dynamic",
	"true",
];

const groups: Record<string, () => string[]> = {
	one() {
		const names =
			"length length_utf8 empty not_empty ascii is_valid_utf8 visible_width lower upper lower_utf8 upper_utf8 reverse reverse_utf8 trim_left trim_right trim_both to_string_cut_to_zero to_valid_utf8 hex unhex bin unbin".split(
				" ",
			);
		return names.flatMap((name) => [
			...hexed(texts.flatMap((text) => calls(name, [text]))),
			...kinds.flatMap((kind) => calls(name, [kind])),
			`SELECT ${name}()`,
			`SELECT ${name}('a', 'b')`,
			`SELECT ${name}(to_string(number)) AS x FROM numbers(12)`,
			`SELECT ${name}(to_string(number)) AS x FROM numbers(0)`,
		]);
	},
	substring: () =>
		["substring", "substring_utf8"].flatMap((name) => [
			...hexed(choices(texts, numbers).flatMap((args) => calls(name, args))),
			...hexed(choices(texts.slice(2, 9), numbers, numbers.slice(0, 11)).flatMap((args) => calls(name, args))),
			...kinds.flatMap((kind) => [...calls(name, [kind, "1"]), ...calls(name, ["'abc'", kind]), ...calls(name, ["'abc'", "1", kind])]),
			`SELECT ${name}('a')`,
			`SELECT ${name}('a', 1, 2, 3)`,
		]),
	left: () =>
		["left", "right", "left_utf8", "right_utf8"].flatMap((name) => [
			...hexed(choices(texts, numbers).flatMap((args) => calls(name, args))),
			...kinds.flatMap((kind) => [...calls(name, [kind, "1"]), ...calls(name, ["'abc'", kind])]),
		]),
	pad: () =>
		["left_pad", "right_pad", "left_pad_utf8", "right_pad_utf8"].flatMap((name) => [
			...hexed(
				choices(texts, ["0", "1", "3", "7", "20", "40"], ["''", "'x'", "'ab'", "'€'", "unhex('e282')"]).flatMap((args) =>
					calls(name, args),
				),
			),
			...kinds.flatMap((kind) => [...calls(name, [kind, "1"]), ...calls(name, ["'abc'", kind]), ...calls(name, ["'abc'", "5", kind])]),
			...calls(name, ["'abc'", "1000001"]),
		]),
	concat: () => [
		...["concat", "concat_assume_injective"].flatMap((name) => [
			...hexed(choices(texts, texts.slice(3, 9)).flatMap((args) => calls(name, args))),
			...kinds.flatMap((kind) => [
				...calls(name, [kind]),
				...calls(name, [kind, "'x'"]),
				...calls(name, [kind, kind]),
				...calls(name, ["'x'", kind, "2"]),
			]),
			`SELECT ${name}(to_string(number), 'x', number, to_fixed_string('ab', 3)) FROM numbers(12)`,
		]),
		...kinds.flatMap((kind) => [...calls("format", ["'<{}>'", kind]), ...calls("format", ["'{1}-{0}'", kind, "'b'"])]),
		...["{", "}", "{{", "}}", "{}", "{a}", "{0", "{0}{}", "{}{0}", "{{{}}}", "{ 0}", "{1}", "{}{}", "a{0}b{0}c", "{{0}}", "{{}", "{}}"].map(
			(pattern) => `SELECT format('${pattern}', 'x')`,
		),
		...["0", "1", "2", "7", "1000001", "18446744073709551615", "-1", "1.5"].flatMap((count) =>
			calls("length(repeat", ["'ab'", `${count})`]).map((sql) => sql.replace(/\)\) AS/, ") AS").replace(/\)\)\)/g, "))")),
		),
		...kinds.flatMap((kind) => [...calls("repeat", [kind, "2"]), ...calls("repeat", ["'abc'", kind])]),
		...hexed(["65", "0", "255", "256", "-1", "1.9", "-1.9", "1e10", "nan", "3000000001.0"].flatMap((code) => calls("char", [code, "66"]))),
		...kinds.flatMap((kind) => calls("char", [kind])),
		"SELECT char()",
		...choices(["''", "'a'", "'ab'", "'a\\n'"], ["'\\n'", "'b'", "''", "'ab'"]).flatMap((args) =>
			calls("append_trailing_char_if_absent", args),
		),
		...kinds.flatMap((kind) => [
			...calls("append_trailing_char_if_absent", [kind, "'x'"]),
			...calls("append_trailing_char_if_absent", ["'x'", kind]),
		]),
	],
	ends: () =>
		["starts_with", "ends_with"].flatMap((name) => [
			...choices(
				["''", "'abc'", "'b'", "'aabc'", "to_fixed_string('abc', 4)", "to_nullable('ab')"],
				["''", "'a'", "'c'", "'bc'", "'ab'", "'c\\0'", "'abcd'", "NULL"],
			).flatMap((args) => calls(name, args)),
			...choices(
				["[]", "[1, 2]", "[1, NULL]", "['a']", "[1.5, nan]", "[[1], [2]]"],
				["[]", "[1]", "[2]", "[NULL]", "[nan]", "[[1]]", "[[2]]", "[-1]", "['a']"],
			).flatMap((args) => calls(name, args)),
			...kinds.flatMap((kind) => [...calls(name, [kind, "'a'"]), ...calls(name, ["'a'", kind])]),
		]),
	translate: () => [
		...["translate", "translate_utf8"].flatMap((name) =>
			hexed(
				choices(
					[...texts, "to_fixed_string('abc', 4)"],
					["''", "'ab'", "'abca'", "'пи'", "'€b'"],
					["''", "'xy'", "'xyzw'", "'ю€'", "'\\0𝄞'"],
				).flatMap((args) => calls(name, args)),
			),
		),
		...kinds.flatMap((kind) => calls("translate", [kind, "'a'", "'b'"])),
	],
};

Object.assign(groups, {
	position() {
		const haystacks = [...texts, "'abcabcabcAbC'", "'ÄäÄ straSSe ß k K'", "to_fixed_string('abcab', 6)"];
		const needles = [
			"''",
			"'a'",
			"'b'",
			"'abc'",
			"'ABC'",
			"'МИР'",
			"'ä'",
			"'Ä s'",
			"'k'",
			"'€'",
			"'\\0'",
			"unhex('82')",
			"unhex('ff')",
			"'the QUICK'",
		];
		// Proton does not come to an end for starts near 2^64, and for tokens without letters in columns.
		const starts = ["0", "1", "2", "4", "7", "13", "100"];
		return ["position", "position_utf8", "position_case_insensitive", "position_case_insensitive_utf8"].flatMap((name) => [
			...choices(haystacks, needles).flatMap((args) => calls(name, args)),
			...choices(haystacks.slice(-5), needles.slice(0, 9), starts).flatMap((args) => calls(name, args)),
			...kinds.flatMap((kind) => [...calls(name, [kind, "'a'"]), ...calls(name, ["'a'", kind]), ...calls(name, ["'a'", "'a'", kind])]),
			`SELECT ${name}('a')`,
			`SELECT ${name}('a', 'a', 1, 2)`,
			`SELECT ${name}(to_string(number), '1') FROM numbers(23)`,
			`SELECT ${name}('0123456789', to_string(number)) FROM numbers(23)`,
			`SELECT ${name}('0123456789', '4', number) FROM numbers(13)`,
		]);
	},
	count() {
		const haystacks = [...texts, "'abcabcabcAbC'", "'aaaaaa'", "'ÄäÄ straSSe ß k K'", "to_fixed_string('abcab', 6)"];
		const needles = ["'a'", "'b'", "'aa'", "'ABC'", "'МИР'", "'ä'", "'Ä s'", "'k'", "'€'", "'\\0'", "unhex('82')"];
		const starts = ["0", "1", "2", "4", "7", "13", "100"];
		return ["count_substrings", "count_substrings_case_insensitive", "count_substrings_case_insensitive_utf8"].flatMap((name) => [
			...choices(haystacks, needles).flatMap((args) => calls(name, args)),
			...choices(haystacks.slice(-5), needles.slice(0, 7), starts).flatMap((args) => calls(name, args)),
			`SELECT ${name}('abc', '')`,
			...kinds.flatMap((kind) => [...calls(name, [kind, "'a'"]), ...calls(name, ["'a'", "'a'", kind])]),
			// Columns of low cardinality have an empty text too, and then Proton does not come to an end.
			...kinds.filter((kind) => !kind.includes("low_cardinality")).flatMap((kind) => calls(name, ["'a'", kind])),
		]);
	},
	token: () =>
		["has_token", "has_token_case_insensitive"].flatMap((name) => [
			...choices([...texts, "'a-b_c abc1 é'"], ["'a'", "'the'", "'THE'", "'b'", "'c'", "'é'", "'a b'", "'привет'", "'МИР'"]).flatMap(
				(args) => calls(name, args),
			),
			...kinds.flatMap((kind) => [...calls(name, [kind, "'a'"]), ...calls(name, ["'a'", kind])]),
		]),
	like() {
		const haystacks = [...texts, "'a%b_c'", "'a\\\\b'", "'line\nend'", "to_fixed_string('abc', 4)"];
		const patterns = [
			"''",
			"'%'",
			"'%%'",
			"'a'",
			"'%a%'",
			"'%A%'",
			"'a%'",
			"'%c'",
			"'_'",
			"'___'",
			"'%и_%'",
			"'%МИР'",
			"'%миР%'",
			"'%Л%о%'",
			"'a\\\\%b%'",
			"'%\\\\_%'",
			"'a\\\\\\\\b'",
			"'%a\\\\b%'",
			"'a\\\\'",
			"'%\\\\'",
			"'%(%'",
			"'%quick%fox%'",
			"'_\\0b%'",
			"'%ß%'",
			"'%K%'",
			"unhex('25ff25')",
			"unhex('ff25')",
			"'%e_d'",
			"'a?b'",
			"'[a]%'",
		];
		return ["like", "not_like", "ilike", "not_ilike"].flatMap((name) => [
			...choices(haystacks, patterns).flatMap((args) => calls(name, args)),
			...kinds.flatMap((kind) => [...calls(name, [kind, "'a'"]), ...calls(name, ["'a'", kind])]),
			`SELECT ${name}(to_string(number), '%1%') FROM numbers(23)`,
			`SELECT ${name}(to_string(number), concat('%', to_string(number % 3), '%')) FROM numbers(23)`,
		]);
	},
	match() {
		const haystacks = [...texts, "'abc\nabd'", "'http://www.example.com/'", "to_fixed_string('abc', 4)"];
		const patterns = [
			"''",
			"'a'",
			"'^a'",
			"'c$'",
			"'a.*c'",
			"'b\n'",
			"'(b)|(c)'",
			"'[a-c]+'",
			"'ab?c'",
			"'(ab)?c'",
			"'abc|x'",
			"'a\\\\'",
			"'a)'",
			"'a\\0b'",
			"'(?i)HELLO'",
			"'(?i:hello), W'",
			"'http://.*com'",
			"'(www)'",
			"'hello'",
			"'((ab)c)'",
			"'(ab|bc)c'",
			"'[[:alpha:]]{3}'",
			"'пр.вет'",
			"'é?b'",
			"'abc{0}'",
			"'(abc){0}'",
			"'(?P<n>abc)'",
			"'(?<n>abc)'",
			"'x*'",
			"'('",
			"'['",
			"'*'",
			"'(?'",
			"'a**'",
			"'\\\\'",
			"'\\\\q'",
			"unhex('ff')",
			"unhex('28ff')",
			"'a}b]c'",
			"'(a'",
			"'\\\\bw'",
			"'(?-s)c.a'",
		];
		return [
			...choices(haystacks, patterns).flatMap((args) => calls("match", args)),
			...kinds.flatMap((kind) => [...calls("match", [kind, "'a'"]), ...calls("match", ["'a'", kind])]),
			"SELECT match(to_string(number), '1|3') FROM numbers(23)",
			"SELECT match(to_string(number), concat('^', to_string(number % 3))) FROM numbers(23)",
			"SELECT match(to_string(number), '(') FROM numbers(0)",
		];
	},
	replace() {
		const haystacks = [...texts, "'aaaa'", "'a.b.c'", "to_fixed_string('abcab', 6)"];
		const needles = ["''", "'a'", "'aa'", "'abc'", "'.'", "'и'", "'€'", "'\\0'", "unhex('82')", "'the quick'"];
		const patterns = [
			"''",
			"'a'",
			"'^'",
			"'$'",
			"'^a'",
			"'.'",
			"'(a)|(b)'",
			"'\\\\b'",
			"'x*'",
			"'[а-я]+'",
			"'(.)(.)'",
			"'a.*'",
			"'(a'",
			"'(((((((((((a)))))))))))'",
			"'\\\\s+'",
		];
		const replacements = ["''", "'<\\\\0>'", "'\\\\1-\\\\2'", "'\\\\\\\\1'", "'x\\\\'", "'\\\\9'", "'\\\\q'"];
		const plain = ["''", "'b'", "'long text'"];
		return [
			...["replace_all", "replace_one"].flatMap((name) => choices(haystacks, needles, plain).flatMap((args) => calls(name, args))),
			...["replace_regexp_all", "replace_regexp_one"].flatMap((name) =>
				choices(haystacks, patterns, replacements).map((args) => `SELECT ${name}(materialize(${args[0]}), ${args[1]}, ${args[2]}) AS x`),
			),
			...["replace_all", "replace_one", "replace_regexp_all", "replace_regexp_one"].flatMap((name) => [
				...kinds.flatMap((kind) => [
					...calls(name, [kind, "'a'", "'b'"]),
					...calls(name, ["'a'", kind, "'b'"]),
					...calls(name, ["'a'", "'a'", kind]),
				]),
				`SELECT ${name}(to_string(number), '1', 'one') FROM numbers(23)`,
				`SELECT ${name}('a', 'a')`,
				`SELECT ${name}(to_string(number), '(', '') FROM numbers(0)`,
			]),
		];
	},
	split() {
		const haystacks = [...texts, "',a,,b, c,'", "' a  b\tc '", "'a1b22c333'", "'--x--'"];
		const separators = ["''", "','", "'--'", "' '", "'а'", "'\\\\d+'", "'(,| )+'", "'^a'", "'x*'", "'('", "'.'", "'€'"];
		const limits = ["0", "1", "2", "3", "-1", "100"];
		const rest = " SETTINGS splitby_max_substrings_includes_remaining_string = 1";
		return [
			...["split_by_char", "split_by_string", "split_by_regexp"].flatMap((name) => [
				...choices(separators, haystacks).flatMap(([a, b]) => [
					`SELECT ${name}(${a}, ${b}) AS x`,
					`SELECT ${name}(${a}, materialize(${b})) AS x`,
				]),
				...choices(separators, haystacks, limits).flatMap(([a, b, c]) => [
					`SELECT ${name}(${a}, materialize(${b}), ${c}) AS x`,
					`SELECT ${name}(${a}, materialize(${b}), ${c}) AS x${rest}`,
				]),
				...kinds.flatMap((kind) => [...calls(name, [kind, "'a'"]), ...calls(name, ["'a'", kind]), ...calls(name, ["'a'", "'a'", kind])]),
				`SELECT ${name}('1', to_string(number)) FROM numbers(23)`,
				`SELECT ${name}('a')`,
				`SELECT ${name}('a', 'b', 1, 2)`,
			]),
			...["split_by_whitespace", "split_by_non_alpha", "alpha_tokens"].flatMap((name) => [
				...haystacks.flatMap((text) => calls(name, [text])),
				...choices(haystacks, limits).flatMap(([a, b]) => [
					`SELECT ${name}(materialize(${a}), ${b}) AS x`,
					`SELECT ${name}(materialize(${a}), ${b}) AS x${rest}`,
				]),
				...kinds.flatMap((kind) => [...calls(name, [kind]), ...calls(name, ["'a'", kind])]),
				`SELECT ${name}()`,
				`SELECT ${name}('a', 1, 2)`,
			]),
		];
	},
	extract() {
		const haystacks = [...texts, "'abc=111, def=222, ghi=333'", "'aXbXc'", "'line\\nend'", "to_fixed_string('abcab', 6)"];
		const patterns = [
			"''",
			"'a'",
			"'(a)'",
			"'(\\\\w+)=(\\\\d+)'",
			"'(\\\\w+)|(,)'",
			"'.'",
			"'(.)'",
			"'(x)*'",
			"'^.'",
			"'(^.)'",
			"'a(X)?'",
			"'[а-я]+'",
			"'()a'",
			"'('",
			"'(?:a)b'",
			"'(?i)([A-C])'",
			"'((a)|(b))(c)?'",
		];
		return [
			...[
				"extract",
				"extract_all",
				"extract_groups",
				"extract_all_groups_vertical",
				"extract_all_groups_horizontal",
				"regexp_extract",
				"count_matches",
				"count_matches_case_insensitive",
			].flatMap((name) => [
				...choices(haystacks, patterns).flatMap((args) => calls(name, args)),
				...kinds.flatMap((kind) => [...calls(name, [kind, "'(a)'"]), ...calls(name, ["'a'", kind])]),
				`SELECT ${name}(to_string(number), '(1)|(2)') FROM numbers(23)`,
				`SELECT ${name}(to_string(number), '(') FROM numbers(0)`,
				`SELECT ${name}('a')`,
			]),
			...choices(haystacks, patterns, ["-1", "0", "1", "2", "3"]).flatMap((args) => calls("regexp_extract", args)),
			...kinds.flatMap((kind) => calls("regexp_extract", ["'a'", "'(a)'", kind])),
			"SELECT regexp_extract('a-b', '(a)-(b)', number) FROM numbers(3)",
			"SELECT regexp_extract('a-b', '(a)-(b)', number) FROM numbers(4)",
			"SELECT regexp_extract(to_string(number), '(a)', 5) FROM numbers(0)",
			"SELECT regexp_extract('a', '(a)', number + 5) FROM numbers(0)",
			"SELECT extract_all_groups_horizontal('aaaa', '(a)') SETTINGS regexp_max_matches_per_row = 3",
			"SELECT extract_all_groups_vertical('aaaa', '(a)') SETTINGS regexp_max_matches_per_row = 3",
			`SELECT extract_all_groups_vertical('a', '${"(a)".repeat(128)}')`,
			...[...haystacks, ...kinds, "'\\0a|b(c)[d]{e}^$.?*+:-\\\\'"].flatMap((text) => calls("regexp_quote_meta", [text])),
		];
	},
	multi() {
		const haystacks = [...texts.slice(0, 9), "'abcabcabc'", "'ÄäÄ straSSe ß'"];
		const needles = [
			"['a', 'b']",
			"['c', 'bc', 'abc']",
			"['', 'x']",
			"['x', 'ABC']",
			"['привет', 'МИР', 'и']",
			"['ä', 'ß']",
			"[]::array(string)",
			"['aaaaaa', 'b', 'the quick']",
		];
		const patterns = ["['a', 'b.']", "['^a', 'c$', 'x']", "['x', '(']", "['', 'x']", "['a)', 'b']", "['[а-я]+', '.']"];
		const suffixes = ["", "_utf8", "_case_insensitive", "_case_insensitive_utf8"];
		const search = ["any", "first_index", "first_position", "all_positions"].flatMap((what) =>
			suffixes.map((suffix) => `multi_search_${what}${suffix}`),
		);
		const match = ["multi_match_any", "multi_match_any_index", "multi_match_all_indices"];
		const fuzzy = ["multi_fuzzy_match_any", "multi_fuzzy_match_any_index", "multi_fuzzy_match_all_indices"];
		return [
			...search.flatMap((name) => [
				...choices(haystacks, needles).flatMap((args) => calls(name, args)),
				...kinds.flatMap((kind) => [...calls(name, [kind, "['a']"]), ...calls(name, ["'a'", kind])]),
				`SELECT ${name}(to_string(number), ['1', '3']) FROM numbers(23)`,
				`SELECT ${name}(to_string(number), [to_string(number % 3), '3']) FROM numbers(23)`,
				`SELECT ${name}(materialize('1'), array_map(x -> to_string(x), range(256)))`,
				`SELECT ${name}('1', array_map(x -> to_string(x), range(256)))`,
			]),
			...match.flatMap((name) => [
				...choices(haystacks, [...needles, ...patterns]).flatMap((args) => calls(name, args)),
				...kinds.flatMap((kind) => [...calls(name, [kind, "['a']"]), ...calls(name, ["'a'", kind])]),
				`SELECT ${name}(to_string(number), ['1', '3$']) FROM numbers(23)`,
				...["max_hyperscan_regexp_length = 3", "max_hyperscan_regexp_total_length = 5", "allow_hyperscan = 0"].flatMap((setting) =>
					["'a'", "materialize('a')"].map((text) => `SELECT ${name}(${text}, ['abcd', 'a', 'b']) SETTINGS ${setting}`),
				),
			]),
			...fuzzy.flatMap((name) => [
				...choices(haystacks.slice(0, 3), ["1", "0", "300", "-1", "to_uint64(5)"], ["['a']", "[]::array(string)"]).flatMap((args) =>
					calls(name, args),
				),
				...kinds.flatMap((kind) => [
					...calls(name, [kind, "1", "['a']"]),
					...calls(name, ["'a'", kind, "['a']"]),
					...calls(name, ["'a'", "1", kind]),
				]),
			]),
		];
	},
	similarity() {
		const samples = [
			...texts,
			"'hello world'",
			"'Hello Wurld, how are you today?'",
			"'привет, как дела'",
			"'ПРИВЕТ, как'",
			"repeat('abcd', 100)",
		];
		const suffixes = ["", "_case_insensitive", "_utf8", "_case_insensitive_utf8"];
		return [
			...["ngram_distance", "ngram_search"].flatMap((base) =>
				suffixes.flatMap((suffix) => [
					...choices(samples, samples).flatMap((args) => calls(base + suffix, args)),
					...kinds.flatMap((kind) => [...calls(base + suffix, [kind, "'a'"]), ...calls(base + suffix, ["'a'", kind])]),
					...choices(["repeat('a', 32769)", "'a'"], ["repeat('a', 32769)", "'a'"]).flatMap((args) => calls(base + suffix, args)),
				]),
			),
			...["tokens", "ngrams"].flatMap((name) => [
				...samples.flatMap((text) =>
					name === "tokens" ? calls(name, [text]) : ["1", "2", "3", "4", "0"].flatMap((size) => calls(name, [text, size])),
				),
				...kinds.flatMap((kind) =>
					name === "tokens" ? calls(name, [kind]) : [...calls(name, [kind, "2"]), ...calls(name, ["'abc'", kind])],
				),
			]),
		];
	},
	base() {
		const encoded = [
			"''",
			"'YQ=='",
			"'YQ='",
			"'YQ'",
			"'Y'",
			"'YWJj'",
			"'YWJjZA=='",
			"'YW Jj'",
			"'A==='",
			"'===='",
			"'YQ==YQ=='",
			"'-_-_'",
			"'+/+/'",
			"'!!=='",
			"'2NEpo7TZRRrLZSi2U'",
			"'111'",
			"'0'",
			"'1l'",
			"'zzzz'",
			"unhex('ff')",
		];
		const encode = ["base58_encode", "base64_encode", "to_base64"];
		const decode = ["base58_decode", "try_base58_decode", "base64_decode", "from_base64", "try_base64_decode"];
		return [
			...encode.flatMap((name) =>
				[...texts, "'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'", "unhex('0000ff00')"].flatMap((text) => calls(name, [text])),
			),
			...hexed(decode.flatMap((name) => encoded.flatMap((text) => calls(name, [text])))),
			...[...encode, ...decode].flatMap((name) => [...kinds.flatMap((kind) => calls(name, [kind])), `SELECT ${name}()`]),
			"SELECT base64_decode(base64_encode(repeat(to_string(number), number))) FROM numbers(60)",
			"SELECT base64_encode(repeat(char(number * 7), number)) FROM numbers(60)",
			"SELECT base58_encode(repeat(char(number * 7), number)) FROM numbers(60)",
			...Array.from(
				{ length: 60 },
				(_, i) => `SELECT hex(try_base64_decode(concat(repeat('QUJD', ${i}), 'QU!D', repeat('QUJD', ${i % 7}), 'QQ')))`,
			),
			...Array.from(
				{ length: 256 },
				(_, i) =>
					`SELECT hex(try_base64_decode(concat('QUJ', char(${i})))), hex(try_base64_decode(concat(repeat('QUJD', 20), char(${i}), repeat('QUJD', 20), 'QQQ')))`,
			),
		];
	},
	pairs() {
		const samples = [
			...texts,
			"'name:neymar, age:31 team:psg,nationality:brazil'",
			"'a:b:c,d;e: f:'",
			`'a"b:c"d x:"q, r" y:'`,
			`'"a b":"c d","":e,"f"g:h,"i":"j'`,
			`'a:x"y"z b:"'`,
			"'age:a\\\\x0A\\\\n\\\\0\\\\N\\\\q b\\\\t:\\\\n c:d\\\\'",
			"'a:\\\\x4 b:\\\\xzz c:\\\\x4z \\\\n:d'",
			`'k:"a\\\\"b" k:c\\\\nd"e'`,
			"to_fixed_string('a:b', 5)",
		];
		const extra = [
			["':'", "','"],
			["'='", "' ,'", "'\\''"],
			["''", "''", "''"],
			["'b'", "'a '", "'c'"],
			["'::'"],
			["':'", "':'"],
			["':'", "','", "':'"],
			["':'", "','", "','"],
			["':'", "'123456789'"],
			["'\\\\'"],
			["':'", "' '", "'\"'", "1"],
		];
		return [
			...["extract_key_value_pairs", "str_to_map", "map_from_string", "extract_key_value_pairs_with_escaping"].flatMap((name) => [
				...hexedMap(samples.flatMap((text) => calls(name, [text]))),
				...hexedMap(choices(samples).flatMap(([text]) => extra.flatMap((more) => calls(name, [text!, ...more])))).filter(
					(_, i) => i % 3 === 0,
				),
				...kinds.flatMap((kind) => [...calls(name, [kind]), ...calls(name, ["'a:b'", kind]), ...calls(name, ["'a:b'", "':'", kind])]),
				`SELECT ${name}()`,
				`SELECT ${name}('a:b, c:d, e:f') SETTINGS extract_key_value_pairs_max_pairs_per_row = 2`,
				`SELECT ${name}('a:b, c:d, e:f') SETTINGS extract_key_value_pairs_max_pairs_per_row = 0`,
				`SELECT ${name}(concat('a:', to_string(number))) FROM numbers(5)`,
			]),
			...[
				"'%{DATA:x} %{WORD:y}'",
				"'%{IP}'",
				"'%{foo}'",
				"'%{INT:a}%{INT:a}'",
				"'(?P<n>\\\\d+).*'",
				"'('",
				"''",
				"'%{TIMESTAMP_ISO8601:t}'",
				"'%{IPV4:ip}|%{INT:n}'",
				"'(a)(?P<b>x)?.*'",
			].flatMap((pattern) =>
				[...samples, "'127.0.0.1'", "'12'", "'2020-01-01 00:00:00'", "'line\\nend'"].flatMap((text) => calls("grok", [text, pattern])),
			),
			// Proton crashes with a text of low_cardinality.
			...kinds.flatMap((kind) => [
				...(kind.includes("low_cardinality") ? [] : calls("grok", [kind, "'a'"])),
				...calls("grok", ["'a'", kind]),
			]),
		];
	},
	markup() {
		const samples = [
			...texts,
			"'<p>a <b> b</b><script type=x>if (a<b) </script > c <style>x</style>d</p>'",
			"'a<!-- b --> c<!-- d > e -->f<!-- g > h'",
			"'<![CDATA[ a  b ]]> c <![CDATA[d]]e'",
			"'<script>a<![CDATA[</script>]]>b</script>c'",
			"'<script foo'",
			"'<script'",
			"'<script>a</scrip></script'",
			"'<scripts>a</scripts> <a'",
			"'a < b > c'",
			"'<!-->a-->b'",
			"'  <br/>  x  \\t\\n y  '",
			"'&lt;&gt;&amp;&quot;&apos;&foo;&'",
			"'&#65;&#x42;&#X43;&#1114111;&#1114112;&#x;&#;&#12a;&#x10FFFF;&#x110000;&#00000065;&#0;'",
			"'&lt'",
			"'a&b;&&lt;; &amp;lt;'",
			`'<a href="b">\\'c\\'</a>'`,
		];
		const names = ["extract_text_from_html", "encode_xml_component", "decode_xml_component"];
		return names.flatMap((name) => [
			...hexed(samples.flatMap((text) => calls(name, [text]))),
			...kinds.flatMap((kind) => calls(name, [kind])),
			`SELECT ${name}()`,
		]);
	},
	queries() {
		const samples = [
			...texts,
			"'select 1'",
			"'SELECT 1, 2 , -3, abc(5) FROM t1234 -- comment\\n WHERE a IN (1, 2, 3)'",
			"' /* x */ select [1, 2], \\'a\\', `a b`, \"q12345\", name12, name123(1), a.b'",
			"'select $$heredoc$$, 0x1F, 1e5; select'",
			"'insert into t values (1, 2), (3, 4)'",
			"'select 1 from system.numbers limit 1, 2'",
			"'select \\'unclosed'",
			"'61f0c404_5cb3_11e7_907b_a6006ad3dba0'",
			"'abcdefabcdefabcdefabcdefabcdefabcdef'",
		];
		const names = ["normalize_query", "normalize_query_keep_names", "normalized_query_hash", "normalized_query_hash_keep_names"];
		return names.flatMap((name) => [
			...samples.flatMap((text) => calls(name, [text])),
			...kinds.flatMap((kind) => calls(name, [kind])),
			`SELECT ${name}()`,
		]);
	},
	demangle() {
		const symbols = [
			"_Z1fv",
			"_ZN1A1BIiJcdEEC2ERKS1_",
			"_ZNSt6vectorIiSaIiEE9push_backEOi",
			"_ZTV1A",
			"_Z1fv.cold",
			"i",
			"a",
			"",
			"abc",
			"_Z",
			"_Z1f",
		];
		const quoted = [...symbols.map((symbol) => `'${symbol}'`), "'_Z1fv\\0abc'", "'привет'", "unhex('ff')"];
		const enabled = (sql: string) => `${sql} SETTINGS allow_introspection_functions = 1`;
		return [
			...quoted.flatMap((text) => calls("demangle", [text])).map(enabled),
			...kinds.flatMap((kind) => calls("demangle", [kind])).map(enabled),
			enabled("SELECT demangle()"),
			enabled("SELECT demangle('a', 'b')"),
			"SELECT demangle('a')",
			"SELECT demangle()",
		];
	},
} satisfies typeof groups);

const chosen = process.argv.slice(2);
const show = Number(process.env.SHOW ?? 20);
for (const [name, make] of Object.entries(groups)) {
	if (chosen.length === 0 || chosen.includes(name)) await compareQueries(name, make(), { show });
}
