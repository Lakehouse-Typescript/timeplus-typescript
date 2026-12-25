import assert from "node:assert/strict";
import { after, test } from "node:test";
import "../../src/functions/json/index.ts";
import { ColumnConst, ColumnString, ColumnVector } from "../../src/columns/index.ts";
import { encodeUtf8 } from "../../src/common/bstr.ts";
import { kernels, useKernels } from "../../src/common/kernels/index.ts";
import { Settings } from "../../src/common/settings.ts";
import { type FunctionContext, findFunction } from "../../src/functions/function.ts";
import { Found, type FoundValue, JsonFinder, type Step } from "../../src/functions/json/find.ts";
import { types } from "../../src/types/index.ts";

after(() => useKernels(true));

/** What the kernel finds, with the place of the value as text. */
function find(texts: readonly string[], ...path: (string | number)[]): unknown[] {
	const { chars, offsets } = ColumnString.of(texts.map(encodeUtf8));
	const steps = path.map((step): Step => (typeof step === "number" ? step : new TextEncoder().encode(step)));
	const found: unknown[] = [];
	// A single text would not be worth the kernel.
	const finder = JsonFinder.make(1000, steps)!;
	const end = finder.forEach({ chars, offsets, step: 1 }, 0, texts.length, ({ kind, start, end, low, high }: FoundValue) => {
		if (kind < 0) found.push(kind);
		else if (kind === 3) found.push(high * 2 ** 32 + (low >>> 0));
		else found.push([kind, new TextDecoder().decode(chars.subarray(start, end))]);
	});
	assert.equal(end, texts.length);
	return found;
}

const { nothing, unclear } = Found;

test("values are found by names and positions", () => {
	const text = ' {"a": 1, "b" : [true, {"c": "x"}, -20 ], "a": 2, "é": {"a": 1.5}, "": null}\n';
	const one = (...path: (string | number)[]) => find([text], ...path)[0];
	assert.equal(one("a"), 1);
	assert.deepEqual(one("b"), [7, '[true, {"c": "x"}, -20 ]']);
	assert.deepEqual(one("b", 0), [2, "true"]);
	assert.deepEqual(one("b", 1, "c"), [6, '"x"']);
	assert.equal(one("b", 2), -20);
	assert.equal(one("b", 3), nothing);
	assert.equal(one("b", "c"), nothing);
	assert.deepEqual(one("é", "a"), [5, "1.5"]);
	assert.deepEqual(one(""), [0, "null"]);
	assert.equal(one(2), 2);
	assert.equal(one("a", "b"), nothing);
	assert.deepEqual(one(), [8, text.trim()]);
});

test("a text is only good if all of it is, and does not go on in the next one", () => {
	const long = "x".repeat(40);
	assert.deepEqual(
		find(
			[
				...[
					'{"a":1,}',
					'{"a":1',
					"}",
					'{"a":1} x',
					'{"a":1}}',
					'{"a":1}',
					'{"a":1}  ',
					"",
					"   ",
					'{"a":"',
					'x"}',
					'{"a":tru',
					"e}",
					'{"a":01}',
				],
				...[
					'{"a":1.}',
					'{"a":1e}',
					'{"a":-}',
					'{"a":1,"b":"\t"}',
					'{"a":1,"b":"\\x"}',
					`{"a":1,"b":"${long}"}`,
					`{"a":1,"b":"${long}}`,
					'{"a":1 "b":2}',
				],
			],
			"a",
		),
		[
			...[nothing, nothing, nothing, nothing, nothing, 1, 1, nothing, nothing, nothing, nothing, nothing, nothing, nothing],
			...[nothing, nothing, nothing, nothing, nothing, 1, nothing, nothing],
		],
	);
	const bytes = (...codes: number[]) => String.fromCharCode(...codes);
	const wrong = [
		bytes(0xc3),
		bytes(0xc0, 0x80),
		bytes(0xe0, 0x80, 0x80),
		bytes(0xed, 0xa0, 0x80),
		bytes(0xf4, 0x90, 0x80, 0x80),
		bytes(0x80),
	];
	const column = ColumnString.of([...wrong, bytes(0xc3, 0xa9), bytes(0xf0, 0x9f, 0x98, 0x80)].map((char) => `["${char}"]`));
	const kinds: number[] = [];
	JsonFinder.make(1000, [])!.forEach({ ...column, chars: column.chars, offsets: column.offsets, step: 1 }, 0, 8, ({ kind }) =>
		kinds.push(kind),
	);
	assert.deepEqual(kinds, [...wrong.map(() => nothing), 7, 7]);
});

test("what only the parser understands is left to it", () => {
	const deep = "[".repeat(1010) + "]".repeat(1010);
	const texts = ["12", '\u{feff}{"a":1}', '{"\\u0061":1}', '{"b":"\\ud83d\\ude00","a":1}', `{"b":${deep},"a":1}`, '{"b":1e400,"a":1}'];
	assert.deepEqual(
		find(texts, "a"),
		texts.map(() => unclear),
	);
	assert.deepEqual(find(['{"a":1234567890123456789}', '{"a":125000000000000000}', '{"a":"\\u0061"}'], "a"), [
		unclear,
		125000000000000000,
		[22, '"\\u0061"'],
	]);
});

let seed = 7;
/** A whole number below `end`. */
function random(end: number): number {
	seed = (Math.imul(seed, 1103515245) + 12345) | 0;
	return ((seed >>> 8) * end) >>> 24;
}

const scalars = [
	"1",
	"-0",
	"-7",
	"0",
	"2.5",
	"-1e3",
	"true",
	"false",
	"null",
	'"x"',
	'"12"',
	'""',
	'"a\\nb"',
	'"é"',
	"18446744073709551615",
	"-9223372036854775808",
	'"\\u00e9"',
];

function randomJson(depth: number): string {
	const kind = depth > 3 ? 0 : random(4);
	if (kind < 2) return scalars[random(scalars.length)]!;
	const parts = Array.from({ length: random(4) }, () => randomJson(depth + 1));
	if (kind === 2) return `[${parts.join(random(2) ? "," : " , ")}]`;
	return `{${parts.map((part) => `"${"abé"[random(3)]}"${random(2) ? ":" : " : "}${part}`).join(",")}}`;
}

test("functions give the same with and without the kernel", () => {
	const texts = Array.from({ length: 3000 }, () => {
		const text = randomJson(0);
		const at = random(text.length + 1);
		return encodeUtf8(random(8) === 0 ? text.slice(0, at) + '",:[]{}\\ 1e'[random(11)]! + text.slice(at + random(2)) : text);
	});
	const paths: readonly (readonly (string | number)[])[] = [[], ["a"], ["b", "a"], [1], ["a", 2], [2, "é"], [-1], ["é", "b", 1]];
	const names = [
		"is_valid_json",
		"json_has",
		"json_type",
		"json_length",
		"json_extract_int",
		"json_extract_uint",
		"json_extract_float",
		"json_extract_bool",
	];
	names.push(
		"json_extract_string",
		"json_extract_raw",
		"json_extract_keys",
		"json_extract_array_raw",
		"json_extract_keys_and_values_raw",
		"json_key",
	);
	const ofType = [
		"int64",
		"uint64",
		"int8",
		"float64",
		"string",
		"bool",
		"nullable(string)",
		"array(nullable(int64))",
		"tuple(a string, b int32)",
		"low_cardinality(string)",
	];
	const calls = [...names.map((name) => ({ name, last: undefined })), ...ofType.map((last) => ({ name: "json_extract", last }))];
	const context = { settings: new Settings() } as FunctionContext;
	let compared = 0;
	for (const { name, last } of calls) {
		const definition = findFunction(name)!;
		for (const path of paths) {
			if (name === "is_valid_json" && path.length > 0) continue;
			const results = [true, false].map((isQuick) => {
				useKernels(isQuick);
				assert.equal(kernels() !== undefined, isQuick);
				const steps = path.map((step) =>
					typeof step === "number"
						? { type: types.int64, column: new ColumnConst(new ColumnVector("i64", BigInt64Array.of(BigInt(step))), texts.length) }
						: { type: types.string, column: new ColumnConst(ColumnString.of([encodeUtf8(step)]), texts.length) },
				);
				if (last) steps.push({ type: types.string, column: new ColumnConst(ColumnString.of([last]), texts.length) });
				const args = [{ type: types.string, column: ColumnString.of(texts) }, ...steps].map((one) => ({
					...one,
					name: "",
					constant: one.column instanceof ColumnConst ? one.column : undefined,
				}));
				let type: ReturnType<typeof definition.returnType>;
				try {
					type = definition.returnType(args, context);
				} catch (error) {
					return String(error);
				}
				const result = definition.execute(args, type, texts.length, context);
				return Array.from({ length: texts.length }, (_, row) => result.get(row));
			});
			if (typeof results[0] !== "string") compared++;
			assert.deepEqual(results[0], results[1], `${name} ${path.join()} ${last}`);
		}
	}
	assert.ok(compared > 100);
});
