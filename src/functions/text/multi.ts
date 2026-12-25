/** Searches for several texts or patterns at once: `multi_search_…`, `multi_match_…` and `multi_fuzzy_match_…`. */
import { ColumnArray, type ColumnConst, type ColumnString, ColumnVector } from "../../columns/index.ts";
import type { ErrorCodeName } from "../../common/error-codes.ts";
import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import { ArrayType, type DataType, IntegerType, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import { type Argument, type FunctionDefinition, illegalType } from "../function.ts";
import { type Matcher, matcherCache } from "./match.ts";
import { countLetters, type Searcher, type SearchKind, searchKinds, searchRows } from "./string-search.ts";
import { isFixed, type Texts, textsOf, toUint64 } from "./texts.ts";

function checkTypes({ name }: { readonly name: string }, haystack: DataType, needles: DataType): void {
	if (haystack.id !== "string") illegalType({ name }, haystack);
	if (!(needles instanceof ArrayType) || needles.nested.id !== "string") illegalType({ name }, needles);
}

function refuseConstantHaystack(name: string, haystack: Argument, needles: Argument): void {
	if (!haystack.column.isConst || needles.column.isConst) return;
	throw new DbError("ILLEGAL_COLUMN", `Function '${name}' doesn't support search with non-constant needles in constant haystack`);
}

/** The needles of all rows: those of row `i` are the texts from `offsets[i * step]` on. */
function needlesOf(argument: Argument): { readonly texts: Texts; readonly offsets: Uint32Array; readonly step: 0 | 1 } {
	const { offsets, data } = dataOf(argument.column) as ColumnArray;
	return { texts: textsOf(data as ColumnString | ColumnConst), offsets, step: argument.column.isConst ? 0 : 1 };
}

const mostNeedles = 255;

/** What is made of the places of needles. */
interface Answer {
	readonly suffix: string;
	readonly type: DataType;
	/** The needles of all rows are counted, not only constant ones. */
	readonly checksAll?: boolean;
	/** How many numbers there are for a row. */
	size(needles: number): number;
	/** Takes the place (from 1 on) of a needle (from 0 on) into account; `first` is the first number of the row. */
	add(result: Float64Array, first: number, needle: number, place: number): void;
}

const answers: readonly Answer[] = [
	{
		suffix: "any",
		type: types.bool,
		size: () => 1,
		add(result, first) {
			result[first] = 1;
		},
	},
	{
		suffix: "first_index",
		type: types.uint64,
		size: () => 1,
		add(result, first, needle) {
			if (result[first] === 0) result[first] = needle + 1;
		},
	},
	{
		suffix: "first_position",
		type: types.uint64,
		size: () => 1,
		add(result, first, _needle, place) {
			if (result[first] === 0 || result[first]! > place) result[first] = place;
		},
	},
	{
		suffix: "all_positions",
		type: new ArrayType(types.uint64),
		checksAll: true,
		size: (needles) => needles,
		add(result, first, needle, place) {
			result[first + needle] = place;
		},
	},
];

function searchFunction(answer: Answer, kind: SearchKind): FunctionDefinition {
	const { utf8 } = kind;
	const definition: FunctionDefinition = {
		name: `multi_search_${answer.suffix}${kind.suffix}`,
		arity: 2,
		returnType([haystack, needles]) {
			checkTypes(definition, haystack!.type, needles!.type);
			return answer.type;
		},
		execute(args, _resultType, rows) {
			const [haystack, needles] = args;
			refuseConstantHaystack(definition.name, haystack!, needles!);
			const { chars, offsets, step } = textsOf(haystack!.column);
			const { texts, offsets: needleOffsets, step: needleStep } = needlesOf(needles!);
			const check = (count: number) => {
				if (count <= mostNeedles) return;
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${definition.name} doesn't match: passed ${count}, should be at most ${mostNeedles}`,
				);
			};
			const needle = (i: number): Uint8Array => texts.chars.subarray(texts.offsets[i], texts.offsets[i + 1]);
			const ends = new Uint32Array(rows + 1);
			for (let row = 0; row < rows; row++) {
				const count = needleOffsets[row * needleStep + 1]! - needleOffsets[row * needleStep]!;
				if (answer.checksAll) check(count);
				ends[row + 1] = ends[row]! + answer.size(count);
			}
			const result = new Float64Array(ends[rows]!);
			const place = (row: number, at: number) => 1 + countLetters(chars, offsets[row * step]!, at, utf8);
			if (isFixed(args as Argument[], 1)) {
				const first = needleOffsets[0]!;
				const count = needleOffsets[1]! - first;
				check(count);
				for (let i = 0; i < count; i++) {
					const bytes = needle(first + i);
					if (bytes.length > 0) {
						searchRows(kind.searcher(bytes), bytes.length, { chars, offsets, step }, rows, (row, at) => {
							answer.add(result, ends[row]!, i, place(row, at));
						});
					} else for (let row = 0; row < rows; row++) if (offsets[row]! < offsets[row + 1]!) answer.add(result, ends[row]!, i, 1);
				}
			} else {
				for (let row = 0; row < rows; row++) {
					const start = offsets[row * step]!;
					const end = offsets[row * step + 1]!;
					const first = needleOffsets[row * needleStep]!;
					for (let i = first; i < needleOffsets[row * needleStep + 1]!; i++) {
						const bytes = needle(i);
						const searcher: Searcher | undefined = bytes.length > 0 ? kind.searcher(bytes) : undefined;
						const at = searcher ? searcher.find(chars, start, end) : start < end ? start : -1;
						if (at >= 0) answer.add(result, ends[row]!, i - first, place(row, at));
					}
				}
			}
			if (answer.type === types.bool) return new ColumnVector("u8", Uint8Array.from(result));
			return answer.type === types.uint64 ? toUint64(result) : new ColumnArray(ends, toUint64(result));
		},
	};
	return definition;
}

for (const kind of searchKinds) register(...answers.map((answer) => searchFunction(answer, kind)));

/** Throws if one of the patterns or all of them together are too long for the settings. */
function checkLengths({ offsets }: Texts, first: number, end: number, settings: Settings): void {
	const most = settings.number("max_hyperscan_regexp_length");
	const mostOfAll = settings.number("max_hyperscan_regexp_total_length");
	for (let i = first; i < end && most > 0; i++) {
		const length = offsets[i + 1]! - offsets[i]!;
		if (length > most) throw new DbError("BAD_ARGUMENTS", `Regexp length too large (${length} > ${most})`);
	}
	const total = offsets[end]! - offsets[first]!;
	if (mostOfAll > 0 && total > mostOfAll) throw new DbError("BAD_ARGUMENTS", `Total regexp lengths too large (${total} > ${mostOfAll})`);
}

function refuseHyperscan(settings: Settings): void {
	if (settings.bool("allow_hyperscan")) return;
	throw new DbError("FUNCTION_NOT_ALLOWED", "Hyperscan functions are disabled, because setting 'allow_hyperscan' is set to 0");
}

/** `multi_match_any` and `multi_match_any_index`, which gives the number of the last pattern that matches. */
function matchFunction(name: string, resultType: DataType): FunctionDefinition {
	const isIndex = resultType !== types.bool;
	return {
		name,
		arity: 2,
		returnType([haystack, patterns]) {
			checkTypes({ name }, haystack!.type, patterns!.type);
			return resultType;
		},
		execute(args, _resultType, rows, { settings }) {
			const [haystack, patterns] = args;
			refuseConstantHaystack(name, haystack!, patterns!);
			refuseHyperscan(settings);
			const texts = textsOf(haystack!.column);
			const needles = needlesOf(patterns!);
			const matcherFor = matcherCache(false, false);
			const matcher = (i: number): Matcher => matcherFor(needles.texts.chars, needles.texts.offsets[i]!, needles.texts.offsets[i + 1]!);
			const result = new Uint32Array(rows);
			if (isFixed(args as Argument[], 1)) {
				const first = needles.offsets[0]!;
				const end = needles.offsets[1]!;
				checkLengths(needles.texts, first, end, settings);
				for (let i = first; i < end; i++) {
					const found = isIndex ? i - first + 1 : 1;
					matcher(i).testAll(texts, rows, (row) => {
						result[row] = found;
					});
				}
			} else {
				for (let row = 0; row < rows; row++) {
					const first = needles.offsets[row * needles.step]!;
					const end = needles.offsets[row * needles.step + 1]!;
					checkLengths(needles.texts, first, end, settings);
					for (let i = first; i < end; i++) {
						const matches = matcher(i).test(texts.chars, texts.offsets[row * texts.step]!, texts.offsets[row * texts.step + 1]!);
						if (matches) result[row] = isIndex ? i - first + 1 : 1;
					}
				}
			}
			return isIndex ? toUint64(result) : new ColumnVector("u8", Uint8Array.from(result));
		},
	};
}

/** Functions that need Hyperscan, which Proton does not have in its releases. They check their arguments and then say so. */
function missingFunction(name: string, resultType: DataType, isFuzzy: boolean, message: string): FunctionDefinition {
	const fail = (code: ErrorCodeName, text: string): never => {
		throw new DbError(code, text);
	};
	return {
		name,
		arity: isFuzzy ? 3 : 2,
		constantArguments: isFuzzy ? [1] : undefined,
		returnType(args) {
			const [haystack, needles, distance] = isFuzzy ? [args[0]!, args[2]!, args[1]!] : [args[0]!, args[1]!];
			if (haystack.type.id !== "string") illegalType({ name }, haystack.type);
			if (distance && !(distance.type instanceof IntegerType && !distance.type.signed)) illegalType({ name }, distance.type);
			checkTypes({ name }, haystack.type, needles.type);
			return resultType;
		},
		execute(args, _resultType, rows, { settings }) {
			const [haystack, needles, distance] = isFuzzy ? [args[0]!, args[2]!, args[1]!] : [args[0]!, args[1]!];
			if (distance && (distance.type as IntegerType).bits > 32) {
				fail(
					"ILLEGAL_COLUMN",
					`Illegal column ${distance.column.isConst ? "Const" : ""}. The number is not const or does not fit in uint32`,
				);
			}
			refuseConstantHaystack(name, haystack, needles);
			refuseHyperscan(settings);
			const { texts, offsets, step } = needlesOf(needles);
			// Without patterns there is nothing that would need it.
			if (resultType instanceof ArrayType) return fail("NOT_IMPLEMENTED", message);
			if (isFixed(args as Argument[], isFuzzy ? 2 : 1)) checkLengths(texts, offsets[0]!, offsets[1]!, settings);
			if (step === 1 || offsets[1]! > offsets[0]!) return fail("NOT_IMPLEMENTED", message);
			return resultType === types.bool ? new ColumnVector("u8", new Uint8Array(rows)) : toUint64(new Uint32Array(rows));
		},
	};
}

const noDistance = "Edit distance multi-search is not implemented when vectorscan is off";
const noIndices = "multi-search all indices is not implemented when vectorscan is off";
const indices = new ArrayType(types.uint64);

register(
	matchFunction("multi_match_any", types.bool),
	matchFunction("multi_match_any_index", types.uint64),
	missingFunction("multi_match_all_indices", indices, false, noIndices),
	missingFunction("multi_fuzzy_match_any", types.bool, true, noDistance),
	missingFunction("multi_fuzzy_match_any_index", types.uint64, true, noDistance),
	missingFunction("multi_fuzzy_match_all_indices", indices, true, noIndices),
);
