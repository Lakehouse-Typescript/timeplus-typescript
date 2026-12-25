/**
 * Compares the random functions with a running Proton: errors and types as they are, and for the numbers the quantiles of many of them.
 * `node conformance/numbers-random.ts [name…]`
 */
import "../src/functions/core/index.ts";
import "../src/functions/numbers/index.ts";
import { bytesToString } from "../src/common/bstr.ts";
import { type CompareOptions, column, constant, FunctionComparer, type Input, randomColumn } from "./functions.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";

const rows = 200_000;

/** Calls whose results are drawn and compared by their quantiles. */
const drawn = [
	"rand()",
	"rand64() / 4294967296",
	"rand64() % 1000003",
	"rand_canonical()",
	...["rand_uniform(-1.5, 3)", "rand_uniform(7, 2)", "rand_normal(5, 2)", "rand_normal(1, -3.)", "rand_log_normal(0.5, 0.7)"],
	...["rand_exponential(3)", "rand_exponential(-2.)"],
	...[0.5, 1, 2, 3, 10, 250, "-0.5", "-1.", "-7."].map((freedom) => `rand_chi_squared(${freedom})`),
	...[1, 2.5, 30].map((freedom) => `rand_student_t(${freedom})`),
	...["rand_fisher_f(3, 10)", "rand_fisher_f(1, 1)", "rand_fisher_f(-1., 2)"],
	...["rand_bernoulli(0.3)", "rand_bernoulli(1)", "rand_bernoulli(0)"],
	...["10, 0.1", "10, 0.95", "1000, 0.003", "1000, 0.4", "100000, 0.7", "4000000000, 0.25", "5.7, 1"].map(
		(list) => `rand_binomial(${list})`,
	),
	...["5, 0.5", "15, 0.9", "100, 0.9", "100, 0.1", "3, 0.01", "10, 1", "0, 0"].map((list) => `rand_negative_binomial(${list})`),
	...[0.5, 1, 5, 9, 10, 30, 1000, 1000000, 2000000000].map((mean) => `rand_poisson(${mean})`),
	"length(random_string(number % 7))",
	"ascii(random_string(1))",
	"ascii(random_printable_ascii(1))",
	"ascii(substring(random_printable_ascii(9), 9))",
	"length_utf8(random_string_utf8(number % 7))",
	"length(random_string_utf8(20))",
	"reinterpret_as_uint32(reverse(random_string_utf8(1)))",
	"ascii(random_fixed_string(3))",
	"bit_count(ascii(fuzz_bits('a', 0.3)))",
	"bit_count(ascii(fuzz_bits(to_fixed_string('ab', 2), 0.001)))",
	"random_in_type('float64') / 1e15",
	"random_in_type('uint8')",
	"random_in_type('int64', 1000000007)",
	"random_in_type('int64', 7)",
	"random_in_type('int64', 123456789012)",
	"random_in_type('float64', x -> x / 2, 9)",
	"to_float64(random_in_type('decimal(9, 2)'))",
	"to_uint32(random_in_type('ipv4'))",
];

const shares = [0.001, 0.01, 0.05, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 0.95, 0.99, 0.999];

async function sampleHere(call: string): Promise<number[]> {
	return bytesToString(await runLocally(`SELECT ${call} FROM numbers(${rows})`, "TSV"))
		.trimEnd()
		.split("\n")
		.map(toNumber);
}

const toNumber = (text: string) =>
	text === "nan" ? Number.NaN : text.endsWith("inf") ? Number(`${text}inity`.replace("inf", "Inf")) : Number(text);

/** The largest distance between the shares of numbers below each value, as in the test of Kolmogorov and Smirnov. */
function distance(a: number[], b: number[]): number {
	const [x, y] = [a, b].map((values) => Float64Array.from(values).sort()) as [Float64Array, Float64Array];
	let [i, j, most] = [0, 0, 0];
	while (i < x.length && j < y.length) {
		const value = Math.min(x[i]!, y[j]!);
		if (Number.isNaN(value)) break;
		while (x[i]! <= value) i++;
		while (y[j]! <= value) j++;
		most = Math.max(most, Math.abs(i / x.length - j / y.length));
	}
	return most;
}

async function compareSamples(call: string): Promise<boolean> {
	const answer = await reference(`SELECT ${call} FROM numbers(${rows})`, "TSV");
	const theirs = answer.text.trimEnd().split("\n").map(toNumber);
	const ours = await sampleHere(call);
	const found = distance(theirs, ours);
	// Two samples of one distribution are further apart than this once in about 1,000 times.
	const limit = 1.95 * Math.sqrt(2 / rows);
	const show = (values: number[]) => {
		const sorted = Float64Array.from(values).sort();
		return shares.map((share) => sorted[Math.floor(share * rows)]!.toPrecision(4)).join(" ");
	};
	if (found <= limit) return true;
	console.log(`${call}: distance ${found.toFixed(5)}\n  proton ${show(theirs)}\n  here   ${show(ours)}`);
	return false;
}

const comparer = new FunctionComparer();
/** Compares types and errors, but not the random values. */
const compareTypes = (name: string, inputs: readonly Input[], options: CompareOptions = {}) =>
	comparer.compare(name, inputs, { normalize: () => 0, ...options });

const strange = [
	"string",
	"date",
	"int8",
	"uint8",
	"uint256",
	"int128",
	"float32",
	"decimal(9, 2)",
	"nullable(uint8)",
	"low_cardinality(uint8)",
	"bool",
];

async function errors(): Promise<void> {
	const names = [
		"uniform",
		"normal",
		"log_normal",
		"exponential",
		"chi_squared",
		"student_t",
		"fisher_f",
		"bernoulli",
		"binomial",
		"negative_binomial",
	];
	const bad = ["nan", "inf", "-1.", "1.5", "1e30", "null", "true", "'a'", "0", "-1", "(1, 2)"];
	for (const name of [...names, "poisson"].map((name) => `rand_${name}`)) {
		const one = constant("0.5");
		for (let count = 0; count < 5; count++) await compareTypes(name, new Array(count).fill(one));
		for (const value of bad.map(constant)) {
			await compareTypes(name, [value]);
			await compareTypes(name, [value, one]);
			await compareTypes(name, [one, value]);
			await compareTypes(name, [one, one, value]);
		}
		for (const type of strange) await compareTypes(name, [randomColumn(type, 3), one], { errorRows: 3 });
		await compareTypes(name, [column("uint8", ["1", "0"]), column("float64", ["0.5", "0.2"])]);
	}
	for (const name of ["rand", "rand64", "rand32", "rand_canonical", "rand_constant"]) {
		await compareTypes(name, []);
		await compareTypes(name, [constant("1"), constant("2")]);
		for (const type of strange) await compareTypes(name, [randomColumn(type, 3)]);
	}
	for (const name of ["random_string", "random_printable_ascii", "random_string_utf8", "random_fixed_string"]) {
		await compareTypes(name, []);
		await compareTypes(name, [constant("1"), constant("2")]);
		await compareTypes(name, [constant("1"), constant("2"), constant("3")]);
		for (const type of strange) await compareTypes(name, [constant(`CAST(3, '${type}')`)]);
		for (const value of [...bad, "2000000000", "5.7", "17000000", "5::uint128", "5::nullable(uint8)"])
			await compareTypes(name, [constant(value)]);
	}
	for (const type of [...strange, "fixed_string(3)"]) {
		await compareTypes("fuzz_bits", [randomColumn(type, 3), constant("0.5")]);
		await compareTypes("fuzz_bits", [constant("'abc'"), randomColumn(type, 1)]);
		await compareTypes("random_in_type", [constant(`'${type}'`)]);
		await compareTypes("random_in_type", [constant(`'${type}'`), constant("1")]);
	}
	for (const value of bad) await compareTypes("fuzz_bits", [constant("'abc'"), constant(value)]);
	for (const value of bad.slice(3)) if (value !== "'a'") await compareTypes("random_in_type", [constant("'int64'"), constant(value)]);
	for (const type of ["1", "'foo'", "'array(int8)'", "'ipv6'", "'uuid'", "'datetime64(3)'"])
		await compareTypes("random_in_type", [constant(type)]);
	comparer.report();
}

const wanted = process.argv.slice(2);
if (wanted.length === 0 || wanted.includes("errors")) await errors();
let same = 0;
const calls = drawn.filter((call) => wanted.length === 0 || wanted.some((name) => call.includes(name)));
for (const call of calls) if (await compareSamples(call)) same++;
if (calls.length > 0) console.log(`${same} of ${calls.length} samples are alike`);
