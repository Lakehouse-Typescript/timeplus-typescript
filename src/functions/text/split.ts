/** Functions that cut texts into arrays of texts: `split_by_…`, `alpha_tokens`, `tokens` and `ngrams`. */
import { ColumnArray, ColumnString, StringBuilder } from "../../columns/index.ts";
import { bytesToString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { QuickRegex } from "../../common/regex/index.ts";
import { Finder } from "../../common/search.ts";
import { promisedLength } from "../../common/utf8.ts";
import { ArrayType, isStringOrFixedString, types } from "../../types/index.ts";
import { type ArgumentDescription, checkArguments } from "../arguments.ts";
import { register } from "../core/define.ts";
import type { Argument, ArgumentInfo, FunctionDefinition } from "../function.ts";
import { constantBytes, isNativeInteger, isUnsigned, type Texts, textsOf, wholeNumbers } from "./texts.ts";

interface Cutter {
	/** Where the next piece begins, or -1 if there is no more. */
	begin(chars: Uint8Array, from: number, end: number): number;
	/** Where the piece ends that begins at `from`, or -1 if it has all of the rest. */
	finish(chars: Uint8Array, from: number, end: number): number;
	/** Where to go on after the last piece. */
	next: number;
	/** The one byte between any two pieces, if it cuts there and nowhere else. */
	readonly byte?: number | undefined;
}

const beginHere = (_chars: Uint8Array, from: number) => from;

/** Every byte is a piece. */
function byteCutter(): Cutter {
	return {
		begin: (_chars, from, end) => (from === end ? -1 : from),
		finish(_chars, from) {
			this.next = from + 1;
			return from + 1;
		},
		next: 0,
	};
}

function textCutter(separator: Uint8Array): Cutter {
	if (separator.length === 0) return byteCutter();
	const finder = new Finder(separator);
	return {
		begin: beginHere,
		finish(chars, from, end) {
			const at = finder.find(chars, from, end);
			this.next = at + separator.length;
			return at;
		},
		next: 0,
		byte: separator.length === 1 ? separator[0] : undefined,
	};
}

/** Cuts wherever one byte is. All other bytes are copied one after the other. */
function cutAtByte({ chars, offsets, step }: Texts, rows: number, separator: number): ColumnArray {
	const size = step === 0 ? rows * (offsets[1]! - offsets[0]!) : offsets[rows]! - offsets[0]!;
	const target = new Uint8Array(size);
	const ends = new Uint32Array(rows + 1);
	let pieces = new Uint32Array(rows * 4 + 2);
	let at = 0;
	let count = 0;
	for (let row = 0; row < rows; row++) {
		const end = offsets[row * step + 1]!;
		for (let i = offsets[row * step]!; i <= end; i++) {
			const byte = i < end ? chars[i]! : separator;
			if (byte !== separator) {
				target[at++] = byte;
				continue;
			}
			if (++count === pieces.length) {
				const grown = new Uint32Array(2 * count);
				grown.set(pieces);
				pieces = grown;
			}
			pieces[count] = at;
		}
		ends[row + 1] = count;
	}
	return new ColumnArray(ends, new ColumnString(pieces.slice(0, count + 1), target.subarray(0, at)));
}

function regexCutter(pattern: Uint8Array): Cutter {
	if (pattern.length === 0) return byteCutter();
	const regex = new QuickRegex(bytesToString(pattern));
	const slots = new Int32Array(2);
	return {
		begin: beginHere,
		finish(chars, from, end) {
			if (!regex.find(chars, from, end, slots)) return -1;
			this.next = slots[1]!;
			return slots[0]!;
		},
		next: 0,
	};
}

/** Pieces are runs of the bytes that have a 1 in `isPart`. */
function wordCutter(isPart: Uint8Array): Cutter {
	return {
		begin(chars, from, end) {
			let at = from;
			while (at < end && isPart[chars[at]!] === 0) at++;
			return at === end ? -1 : at;
		},
		finish(chars, from, end) {
			let at = from;
			while (at < end && isPart[chars[at]!] === 1) at++;
			this.next = at;
			return at;
		},
		next: 0,
	};
}

const bytesWhere = (pattern: RegExp) => Uint8Array.from({ length: 256 }, (_, byte) => (pattern.test(String.fromCharCode(byte)) ? 1 : 0));

const text: ArgumentDescription = { name: "s", expected: "String", accepts: ({ id }) => id === "string" };
const separator: ArgumentDescription = { ...text, name: "separator", expected: "const String", mustBeConstant: true };
const maxSubstrings: ArgumentDescription = {
	name: "max_substrings",
	expected: "const Number",
	accepts: isNativeInteger,
	mustBeConstant: true,
};

/** The most pieces that are wanted. */
function limitOf(argument: Argument | undefined): number {
	if (!argument) return Number.POSITIVE_INFINITY;
	const limit = wholeNumbers(argument.column, false).data[0]!;
	return limit > 0 ? limit : Number.POSITIVE_INFINITY;
}

/** `position` is that of the text; what is before it are the arguments of `makeCutter`. */
function splitFunction(
	name: string,
	position: 0 | 1,
	makeCutter: (separator: Argument) => Cutter,
	aliases: readonly string[] = [],
): FunctionDefinition {
	const needed = position === 1 ? [separator, text] : [text];
	return {
		name,
		aliases,
		returnType(args) {
			checkArguments(name, args, needed, [maxSubstrings]);
			return new ArrayType(types.string);
		},
		execute(args, _resultType, rows, { settings }) {
			const cutter = makeCutter(args[0]!);
			const limit = limitOf(args[position + 1]);
			const keepsRest = settings.bool("splitby_max_substrings_includes_remaining_string");
			const texts = textsOf(args[position]!.column);
			if (cutter.byte !== undefined && limit === Number.POSITIVE_INFINITY) return cutAtByte(texts, rows, cutter.byte);
			const { chars, offsets, step } = texts;
			const pieces = new StringBuilder(rows * 5, offsets.at(-1)! - offsets[0]!);
			const ends = new Uint32Array(rows + 1);
			for (let row = 0; row < rows; row++) {
				const end = offsets[row * step + 1]!;
				let from = offsets[row * step]!;
				for (let count = 1; ; count++) {
					from = cutter.begin(chars, from, end);
					if (from < 0 || (count > limit && !keepsRest)) break;
					const pieceEnd = count === limit && keepsRest ? -1 : cutter.finish(chars, from, end);
					pieces.appendBytes(chars, from, pieceEnd < 0 ? end : pieceEnd);
					if (pieceEnd < 0) break;
					from = cutter.next;
				}
				ends[row + 1] = pieces.size;
			}
			return new ColumnArray(ends, pieces.finish());
		},
	};
}

const tokenBytes = bytesWhere(/[0-9A-Za-z\x80-\xff]/);

register({
	name: "tokens",
	arity: 1,
	returnType([arg]) {
		checkTokenText("tokens", arg!);
		return new ArrayType(types.string);
	},
	execute([arg], _resultType, rows) {
		const { chars, offsets } = textsOf(arg!.column);
		const cutter = wordCutter(tokenBytes);
		const pieces = new StringBuilder(rows * 5, offsets[rows]! - offsets[0]!);
		const ends = new Uint32Array(rows + 1);
		for (let row = 0; row < rows; row++) {
			const end = offsets[row + 1]!;
			for (let at = cutter.begin(chars, offsets[row]!, end); at >= 0; at = cutter.begin(chars, cutter.next, end)) {
				pieces.appendBytes(chars, at, cutter.finish(chars, at, end));
			}
			ends[row + 1] = pieces.size;
		}
		return new ColumnArray(ends, pieces.finish());
	},
});

register({
	name: "ngrams",
	arity: 2,
	constantArguments: [1],
	returnType([arg, size]) {
		checkTokenText("ngrams", arg!);
		if (!isUnsigned(size!.type) || !isNativeInteger(size!.type) || !size!.constant) {
			throw new DbError("BAD_ARGUMENTS", `Function ngrams second argument type should be constant uint. Actual ${size!.type.name}`);
		}
		return new ArrayType(types.string);
	},
	execute([arg, size], _resultType, rows) {
		const { chars, offsets } = textsOf(arg!.column);
		const wanted = wholeNumbers(size!.column, false).data[0]!;
		const pieces = new StringBuilder(offsets[rows]! - offsets[0]!);
		const ends = new Uint32Array(rows + 1);
		for (let row = 0; row < rows; row++) {
			const end = offsets[row + 1]!;
			let last = offsets[row]!;
			let count = 0;
			for (let first = last; first < end; first += promisedLength(chars[first]!)) {
				if (last < first) last = first;
				for (; count < wanted && last < end; count++) last += promisedLength(chars[last]!);
				if (count < wanted) break;
				pieces.appendBytes(chars, first, Math.min(last, end));
				if (count > 0) count--;
			}
			ends[row + 1] = pieces.size;
		}
		return new ColumnArray(ends, pieces.finish());
	},
});

function checkTokenText(name: string, { type }: ArgumentInfo): void {
	if (isStringOrFixedString(type)) return;
	throw new DbError("BAD_ARGUMENTS", `Function ${name} first argument type should be string or fixed_string. Actual ${type.name}`);
}

register(
	splitFunction("split_by_char", 1, (argument) => {
		const bytes = constantBytes(argument);
		if (bytes.length !== 1) {
			throw new DbError("BAD_ARGUMENTS", "Illegal separator for function split_by_char. Must be exactly one byte.");
		}
		return textCutter(bytes);
	}),
	splitFunction("split_by_string", 1, (argument) => textCutter(constantBytes(argument))),
	splitFunction("split_by_regexp", 1, (argument) => regexCutter(constantBytes(argument))),
	splitFunction("split_by_whitespace", 0, () => wordCutter(bytesWhere(/[^ \t\n\r\f\v]/))),
	splitFunction("split_by_non_alpha", 0, () => wordCutter(bytesWhere(/[^ \t\n\r\f\v!-/:-@[-`{-~]/))),
	splitFunction("alpha_tokens", 0, () => wordCutter(bytesWhere(/[A-Za-z]/)), ["split_by_alpha"]),
);
