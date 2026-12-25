/** What a regular expression finds in texts: `extract`, `extract_all`, `extract_groups`, `count_matches` and others. */
import { ColumnArray, StringBuilder } from "../../columns/index.ts";
import { bytesToString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { QuickRegex, type Regex } from "../../common/regex/index.ts";
import { ArrayType, isStringOrFixedString, types } from "../../types/index.ts";
import { type ArgumentDescription, checkArguments } from "../arguments.ts";
import { register } from "../core/define.ts";
import { type Argument, type FunctionDefinition, illegalType } from "../function.ts";
import { constantBytes, isNativeInteger, TextWriter, textsOf, textToText, toUint64, wholeNumbers } from "./texts.ts";

const regexOf = (argument: Argument, caseless = false) => new QuickRegex(bytesToString(constantBytes(argument)), { caseless });

register({
	name: "extract",
	arity: 2,
	constantArguments: [1],
	dynamicResult: types.string,
	returnType(args) {
		for (const { type } of args) if (type.id !== "string") illegalType({ name: "extract" }, type);
		return types.string;
	},
	execute([haystack, pattern], _resultType, rows) {
		const regex = regexOf(pattern!);
		const { chars, offsets } = textsOf(haystack!.column);
		const group = regex.groups > 0 ? 2 : 0;
		const slots = new Int32Array(group + 2);
		const result = new StringBuilder(rows, (offsets[rows]! - offsets[0]!) >> 2);
		for (let row = 0; row < rows; row++) {
			if (regex.find(chars, offsets[row]!, offsets[row + 1]!, slots) && slots[group]! >= 0) {
				result.appendBytes(chars, slots[group]!, slots[group + 1]!);
			} else result.appendDefault();
		}
		return result.finish();
	},
});

register({
	name: "extract_all",
	arity: 2,
	returnType(args) {
		const accepts: ArgumentDescription["accepts"] = ({ id }) => id === "string";
		checkArguments("extract_all", args, [
			{ name: "haystack", expected: "String", accepts },
			{ name: "pattern", expected: "const String", accepts, mustBeConstant: true },
		]);
		return new ArrayType(types.string);
	},
	/** The search for more ends with the first empty match. */
	execute([haystack, pattern], _resultType, rows) {
		const regex = regexOf(pattern!);
		const { chars, offsets } = textsOf(haystack!.column);
		const group = regex.groups > 0 ? 2 : 0;
		const slots = new Int32Array(group + 2);
		const pieces = new StringBuilder(rows);
		const ends = new Uint32Array(rows + 1);
		for (let row = 0; row < rows; row++) {
			const end = offsets[row + 1]!;
			for (let from = offsets[row]!; from <= end && regex.find(chars, from, end, slots) && slots[1]! > slots[0]!; from = slots[1]!) {
				pieces.appendBytes(chars, Math.max(slots[group]!, 0), Math.max(slots[group + 1]!, 0));
			}
			ends[row + 1] = pieces.size;
		}
		return new ColumnArray(ends, pieces.finish());
	},
});

/** The expression of functions that work with all of its groups. */
function withGroups(argument: Argument, name: string): Regex {
	const pattern = bytesToString(constantBytes(argument));
	if (pattern === "") throw new DbError("BAD_ARGUMENTS", `${name} of 'needle' argument must be greater than 0.`);
	const { regex } = new QuickRegex(pattern);
	if (!regex || regex.groups === 0) throw new DbError("BAD_ARGUMENTS", `There are no groups in regexp: ${pattern}`);
	return regex;
}

function checkHaystackAndNeedle(name: string, args: readonly Argument[]): void {
	const text = { expected: "const string or const fixed_string", accepts: isStringOrFixedString };
	checkArguments(name, args, [
		{ ...text, name: "haystack" },
		{ ...text, name: "needle", mustBeConstant: true },
	]);
}

register({
	name: "extract_groups",
	arity: 2,
	ownConstants: true,
	returnType(args) {
		checkHaystackAndNeedle("extract_groups", args as readonly Argument[]);
		return new ArrayType(types.string);
	},
	execute([haystack, needle], _resultType, rows) {
		const regex = withGroups(needle!, "extract_groups length");
		const { chars, offsets, step } = textsOf(haystack!.column);
		const slots = new Int32Array(2 * regex.groups + 2);
		const pieces = new StringBuilder(rows);
		const ends = new Uint32Array(rows + 1);
		for (let row = 0; row < rows; row++) {
			const start = offsets[row * step]!;
			if (regex.find(chars, start, offsets[row * step + 1]!, start, slots)) {
				for (let i = 2; i < slots.length; i += 2) pieces.appendBytes(chars, Math.max(slots[i]!, 0), Math.max(slots[i + 1]!, 0));
			}
			ends[row + 1] = pieces.size;
		}
		return new ColumnArray(ends, pieces.finish());
	},
});

const mostGroups = 127;

/** All groups of all matches: an array for each match, or, if `byGroup`, an array for each group. */
function allGroupsFunction(name: string, byGroup: boolean, aliases: readonly string[] = []): FunctionDefinition {
	return {
		name,
		aliases,
		exactNames: aliases,
		arity: 2,
		returnType(args) {
			checkHaystackAndNeedle(name, args as readonly Argument[]);
			return new ArrayType(new ArrayType(types.string));
		},
		execute([haystack, needle], _resultType, rows, { settings }) {
			const regex = withGroups(needle!, "Length");
			const { groups } = regex;
			if (groups > mostGroups) throw new DbError("BAD_ARGUMENTS", `Too many groups in regexp: ${groups}, max: ${mostGroups}`);
			const most = byGroup ? settings.number("regexp_max_matches_per_row") : Number.POSITIVE_INFINITY;
			const { chars, offsets } = textsOf(haystack!.column);
			const slots = new Int32Array(2 * groups + 2);
			const pieces = new StringBuilder(rows);
			const outer = new Uint32Array(rows + 1);
			const inner = [0];
			/** Starts and ends of the groups of one row, match by match. */
			const found: number[] = [];
			for (let row = 0; row < rows; row++) {
				const end = offsets[row + 1]!;
				found.length = 0;
				for (let from = offsets[row]!, matches = 1; from < end && regex.find(chars, from, end, from, slots); matches++) {
					if (matches > most) {
						throw new DbError("TOO_LARGE_ARRAY_SIZE", `Too many matches per row (> ${most}) in the result of function ${name}`);
					}
					for (let i = 2; i < slots.length; i++) found.push(Math.max(slots[i]!, 0));
					from = Math.max(slots[1]!, slots[0]! + 1);
				}
				const count = found.length / (2 * groups);
				const [arrays, length, stride, next] = byGroup ? [groups, count, 2 * groups, 2] : [count, groups, 2, 2 * groups];
				for (let array = 0; array < arrays; array++) {
					for (let i = 0; i < length; i++) {
						const at = array * next + i * stride;
						pieces.appendBytes(chars, found[at]!, found[at + 1]!);
					}
					inner.push(pieces.size);
				}
				outer[row + 1] = inner.length - 1;
			}
			return new ColumnArray(outer, new ColumnArray(Uint32Array.from(inner), pieces.finish()));
		},
	};
}

register(
	allGroupsFunction("extract_all_groups_vertical", false, ["extract_all_groups"]),
	allGroupsFunction("extract_all_groups_horizontal", true),
);

register({
	name: "regexp_extract",
	constantArguments: [1],
	returnType(args) {
		if (args.length !== 2 && args.length !== 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Number of arguments for function regexp_extract doesn't match: passed ${args.length}`,
			);
		}
		for (const [i, { type }] of args.entries()) {
			if (i < 2 ? type.id === "string" : isNativeInteger(type)) continue;
			const place = ["first", "second", "third"][i];
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of ${place} argument of function regexp_extract`);
		}
		return types.string;
	},
	execute([haystack, pattern, index], _resultType, rows) {
		const regex = regexOf(pattern!);
		const { chars, offsets, step } = textsOf(haystack!.column);
		const indexes = index ? wholeNumbers(index.column, true) : { data: [1], step: 0 };
		const check = (group: number) => {
			if (group >= 0 && group <= regex.groups) return;
			throw new DbError(
				"INDEX_OF_POSITIONAL_ARGUMENT_IS_OUT_OF_RANGE",
				`Index value ${group} for regexp pattern \`${bytesToString(constantBytes(pattern!))}\` in function regexp_extract is out-of-range, ` +
					`should be in [0, ${regex.groups + 1})`,
			);
		};
		if (indexes.step === 0) check(indexes.data[0]!);
		const slots = new Int32Array(2 * regex.groups + 2);
		const result = new StringBuilder(rows, (offsets.at(-1)! - offsets[0]!) >> 2);
		for (let row = 0; row < rows; row++) {
			const group = indexes.data[row * indexes.step]!;
			check(group);
			if (regex.find(chars, offsets[row * step]!, offsets[row * step + 1]!, slots) && slots[2 * group]! >= 0) {
				result.appendBytes(chars, slots[2 * group]!, slots[2 * group + 1]!);
			} else result.appendDefault();
		}
		return result.finish();
	},
});

function countFunction(name: string, caseless: boolean): FunctionDefinition {
	return {
		name,
		anyCase: false,
		arity: 2,
		dynamicResult: types.uint64,
		returnType(args) {
			for (const [i, what] of [[1, "second argument (pattern)"] as const, [0, "first argument (haystack)"] as const]) {
				if (isStringOrFixedString(args[i]!.type)) continue;
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Illegal type ${args[i]!.type.name} of ${what} of function ${name}. Must be string/fixed_string.`,
				);
			}
			return types.uint64;
		},
		execute([haystack, pattern], _resultType, rows) {
			if (!pattern!.column.isConst) {
				throw new DbError("ILLEGAL_COLUMN", `The second argument of function ${name} should be a constant string with the pattern`);
			}
			const regex = regexOf(pattern!, caseless);
			const { chars, offsets, step } = textsOf(haystack!.column);
			const slots = new Int32Array(2);
			const result = new Uint32Array(rows);
			for (let row = 0; row < rows; row++) {
				const end = offsets[row * step + 1]!;
				let count = 0;
				// Each search takes the rest for a new text, and an empty match ends them.
				for (let from = offsets[row * step]!; from < end && regex.find(chars, from, end, slots) && slots[1]! > slots[0]!; from = slots[1]!)
					count++;
				result[row] = count;
			}
			return toUint64(result);
		},
	};
}

register(countFunction("count_matches", false), countFunction("count_matches_case_insensitive", true));

const isSpecial = Uint8Array.from({ length: 256 }, (_, byte) => ("\0\\|()^$.[]?*+{:-".includes(String.fromCharCode(byte)) ? 1 : 0));

register(
	textToText(
		"regexp_quote_meta",
		(column) => {
			const { chars, offsets } = textsOf(column);
			const rows = offsets.length - 1;
			const writer = new TextWriter(rows, 1.25 * (offsets[rows]! - offsets[0]!));
			for (let row = 0; row < rows; row++) {
				for (let at = offsets[row]!; at < offsets[row + 1]!; at++) {
					if (isSpecial[chars[at]!] === 1) writer.addByte(0x5c);
					writer.addByte(chars[at]!);
				}
				writer.endRow();
			}
			return writer.finish();
		},
		{
			returnType([arg]) {
				if (arg!.type.id === "string") return types.string;
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Illegal type ${arg!.type.name} of 1 argument of function regexp_quote_meta. Must be String.`,
				);
			},
		},
	),
);
