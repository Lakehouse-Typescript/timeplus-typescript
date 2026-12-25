/** What the functions have in common that look for one text in another. */
import { ColumnConst, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { CaselessFinder, Finder, smallAscii } from "../../common/search.ts";
import { countCharacters } from "../../common/utf8.ts";
import { isStringOrFixedString, types } from "../../types/index.ts";
import { type FunctionDefinition, illegalType } from "../function.ts";
import { isUnsigned, type Numbers, type Texts, textsOf, wholeNumbers, wrongCount } from "./texts.ts";

/** Finds a text in `chars[from, end)` and gives its place, or -1. */
export interface Searcher {
	/** What it finds depends on where it starts, if a text is not UTF-8. So it has to look at each row for itself. */
	readonly isByRow?: boolean;
	find(chars: Uint8Array, from: number, end: number): number;
}

/** The ways to compare texts, by the end of the names of functions. */
export interface SearchKind {
	readonly suffix: string;
	/** Positions are those of characters, not of bytes. */
	readonly utf8: boolean;
	searcher(needle: Uint8Array): Searcher;
}

export const searchKinds: readonly SearchKind[] = [
	{ suffix: "", utf8: false, searcher: (needle) => new Finder(needle) },
	{ suffix: "_utf8", utf8: true, searcher: (needle) => new Finder(needle) },
	{ suffix: "_case_insensitive", utf8: false, searcher: (needle) => new Finder(needle, smallAscii) },
	{ suffix: "_case_insensitive_utf8", utf8: true, searcher: (needle) => new CaselessFinder(needle) },
];

/** The place `count` characters further on, but not behind `end`. */
export function advance(chars: Uint8Array, from: number, end: number, count: number, utf8: boolean): number {
	if (!utf8) return Math.min(from + count, end);
	let left = count;
	for (let at = from; at < end; at++) {
		if ((chars[at]! & 0xc0) !== 0x80 && left-- === 0) return at;
	}
	return end;
}

export const countLetters = (chars: Uint8Array, start: number, end: number, utf8: boolean): number =>
	utf8 ? countCharacters(chars, start, end) : end - start;

/**
 * Calls `found` for each row that has the needle, with the place of the first one, in one pass over all rows. `length` is that of the needle in
 * bytes and must not be 0.
 */
export function searchRows(
	searcher: Searcher,
	length: number,
	{ chars, offsets }: Texts,
	rows: number,
	found: (row: number, at: number) => void,
): void {
	if (searcher.isByRow) {
		for (let row = 0; row < rows; row++) {
			const at = searcher.find(chars, offsets[row]!, offsets[row + 1]!);
			if (at >= 0) found(row, at);
		}
		return;
	}
	const end = offsets[rows]!;
	let row = 0;
	let from = offsets[0]!;
	while (from < end) {
		const at = searcher.find(chars, from, end);
		if (at < 0) return;
		while (offsets[row + 1]! <= at) row++;
		from = offsets[row + 1]!;
		if (at + length <= from) found(row, at);
		row++;
	}
}

/** The numbers of a function for a haystack and a needle; `starts` says where to begin. */
export type Search = (args: SearchArguments, result: Float64Array) => void;

export interface SearchArguments {
	readonly haystacks: Texts;
	readonly needles: Texts;
	/** Undefined if there is no such argument. */
	readonly starts: Numbers | undefined;
	readonly rows: number;
}

/** A function of a haystack, a needle and maybe a number of the character to start at. */
export function searchFunction(
	name: string,
	{ starts, ...more }: Partial<FunctionDefinition> & Pick<FunctionDefinition, "execute" | "dynamicResult"> & { readonly starts: boolean },
): FunctionDefinition {
	const definition: FunctionDefinition = {
		name,
		arity: starts ? undefined : 2,
		returnType(args) {
			if (args.length < 2 || args.length > 3) throw wrongCount(name, args.length, "2 or 3");
			const [haystack, needle, start] = args;
			if (!isStringOrFixedString(haystack!.type)) illegalType(definition, haystack!.type);
			if (needle!.type.id !== "string") illegalType(definition, needle!.type);
			if (start && !isUnsigned(start.type)) illegalType(definition, start.type);
			return definition.dynamicResult!;
		},
		...more,
	};
	return definition;
}

/** A function that gives a number of uint64 for a haystack and a needle, and does not work with columns of fixed strings. */
export function numberSearchFunction(name: string, search: Search, aliases: readonly string[] = []): FunctionDefinition {
	return searchFunction(name, {
		aliases,
		starts: true,
		ownConstants: true,
		dynamicResult: types.uint64,
		execute([haystack, needle, start], _resultType, rows) {
			if (haystack!.type.id === "fixed_string" && !haystack!.column.isConst) refuseFixedString(name);
			const isConst = haystack!.column.isConst && needle!.column.isConst && (!start || start.column.isConst);
			const result = new Float64Array(isConst ? 1 : rows);
			const starts = start && wholeNumbers(start.column, false);
			search({ haystacks: textsOf(haystack!.column), needles: textsOf(needle!.column), starts, rows: result.length }, result);
			const words = new Uint32Array(result.length * 2);
			for (let row = 0; row < result.length; row++) words[2 * row] = result[row]!;
			const column = new ColumnVector("u64", new BigUint64Array(words.buffer));
			return isConst ? new ColumnConst(column, rows) : column;
		},
	});
}

export function refuseFixedString(name: string): never {
	throw new DbError("ILLEGAL_COLUMN", `Function '${name}' doesn't support fixed_string haystack argument`);
}
