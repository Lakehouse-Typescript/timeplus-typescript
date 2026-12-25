import type { ErrorCodeName } from "./error-codes.ts";
import { DbError, markTextError } from "./errors.ts";

/** Brings values of settings into the form in which they are kept, with the errors that wrong ones have. */

interface Choice {
	code: ErrorCodeName;
	/** In the order in which errors list them. */
	names: readonly string[];
	/** Takes several of the names, with commas or spaces between them. */
	isList?: boolean;
}

const choices: Readonly<Record<string, Choice>> = {
	ArrowCompression: { code: "BAD_ARGUMENTS", names: ["zstd", "lz4_frame", "none"] },
	DateTimeInputFormat: { code: "BAD_ARGUMENTS", names: ["best_effort", "basic"] },
	DateTimeOutputFormat: { code: "BAD_ARGUMENTS", names: ["unix_timestamp", "iso", "simple"] },
	DefaultDatabaseEngine: { code: "BAD_ARGUMENTS", names: ["Atomic", "Ordinary"] },
	DistributedDDLOutputMode: { code: "BAD_ARGUMENTS", names: ["never_throw", "null_status_on_timeout", "throw", "none"] },
	DistributedProductMode: { code: "UNKNOWN_DISTRIBUTED_PRODUCT_MODE", names: ["allow", "global", "local", "deny"] },
	EnumComparingMode: { code: "BAD_ARGUMENTS", names: ["by_names_case_insensitive", "by_values", "by_names"] },
	EscapingRule: { code: "BAD_ARGUMENTS", names: ["Raw", "XML", "JSON", "None", "CSV", "Quoted", "Escaped"] },
	ExecuteMode: { code: "BAD_ARGUMENTS", names: ["recover", "subscribe", "normal"] },
	HandleKafkaErrorMode: { code: "BAD_ARGUMENTS", names: ["stream", "default"] },
	HashJoinType: { code: "BAD_ARGUMENTS", names: ["hybrid", "memory"] },
	HashTableType: { code: "BAD_ARGUMENTS", names: ["hybrid", "memory"] },
	JoinAlgorithm: {
		code: "UNKNOWN_JOIN",
		names: [
			"full_sorting_merge",
			"grace_hash",
			"parallel_hash",
			"direct",
			"prefer_partial_merge",
			"hash",
			"partial_merge",
			"auto",
			"default",
		],
		isList: true,
	},
	JoinStrictness: { code: "UNKNOWN_JOIN", names: ["ANY", "ALL", ""] },
	LoadBalancing: {
		code: "UNKNOWN_LOAD_BALANCING",
		names: ["round_robin", "in_order", "nearest_hostname", "first_or_random", "random"],
	},
	LocalFSReadMethod: { code: "BAD_ARGUMENTS", names: ["read", "pread", "mmap"] },
	LogQueriesType: {
		code: "BAD_ARGUMENTS",
		names: ["EXCEPTION_WHILE_PROCESSING", "EXCEPTION_BEFORE_START", "QUERY_FINISH", "QUERY_START"],
	},
	MsgPackUUIDRepresentation: { code: "BAD_ARGUMENTS", names: ["ext", "str", "bin"] },
	MySQLDataTypesSupport: {
		code: "UNKNOWN_MYSQL_DATATYPES_SUPPORT_LEVEL",
		names: ["date2string", "datetime64", "date2date32", "decimal"],
		isList: true,
	},
	ORCCompression: { code: "BAD_ARGUMENTS", names: ["zstd", "lz4", "zlib", "snappy", "none"] },
	OverflowMode: { code: "UNKNOWN_OVERFLOW_MODE", names: ["break", "throw"] },
	OverflowModeGroupBy: { code: "UNKNOWN_OVERFLOW_MODE", names: ["any", "break", "throw"] },
	ParallelReplicasCustomKeyFilterType: { code: "BAD_ARGUMENTS", names: ["range", "default"] },
	ParquetCompression: { code: "BAD_ARGUMENTS", names: ["brotli", "gzip", "none", "zstd", "lz4", "snappy"] },
	ParquetVersion: { code: "BAD_ARGUMENTS", names: ["2.6", "2.latest", "2.4", "1.0"] },
	RecoveryPolicy: { code: "BAD_ARGUMENTS", names: ["best_effort", "strict"] },
	ShortCircuitFunctionEvaluation: { code: "BAD_ARGUMENTS", names: ["disable", "force_enable", "enable"] },
	TotalsMode: {
		code: "UNKNOWN_TOTALS_MODE",
		names: ["after_having_auto", "after_having_exclusive", "after_having_inclusive", "before_having"],
	},
	TransactionsWaitCSNMode: { code: "BAD_ARGUMENTS", names: ["wait_unknown", "wait", "async"] },
	UnionMode: { code: "UNKNOWN_UNION", names: ["DISTINCT", "ALL", ""] },
};

/** An error in the text of a number or of a map. */
function wrongText(code: ErrorCodeName, message: string): never {
	throw markTextError(new DbError(code, message));
}

function chosen(type: string, { code, names }: Choice, text: string): string {
	if (names.includes(text)) return text;
	const list = names.map((name) => `'${name}'`).join(", ");
	throw new DbError(code, `Unexpected value of ${type}: '${text}'. Must be one of [${list}]`);
}

const isDigit = (character: string | undefined): boolean => character !== undefined && character >= "0" && character <= "9";

/** The whole number that a text begins with, and where it ends. Text without a number is a zero. */
function leadingWhole(text: string, isSigned: boolean): { value: bigint; end: number } {
	if (text === "") throw new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof");
	let start = 0;
	for (; text[start] === "+" || text[start] === "-"; start++) {
		if (start > 0) wrongText("CANNOT_PARSE_NUMBER", "Cannot parse number with multiple sign (+/-) characters");
		if (text[start] === "-" && !isSigned) wrongText("CANNOT_PARSE_NUMBER", "Unsigned type must not contain '-' symbol");
	}
	let end = start;
	while (isDigit(text[end])) end++;
	if (end > start) return { value: BigInt(text.slice(start, end)) * (text[0] === "-" ? -1n : 1n), end };
	if (start === 0) return { value: 0n, end };
	return wrongText("CANNOT_PARSE_NUMBER", "Cannot parse number with a sign character but without any numeric character");
}

function checkEnd(text: string, end: number): void {
	if (end >= text.length) return;
	wrongText("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot parse input: expected 'eof' before: '${text.slice(end)}'`);
}

const sizes: Readonly<Record<string, readonly [decimal: bigint, bits: bigint]>> = {
	k: [1000n, 10n],
	K: [1000n, 10n],
	M: [1000n ** 2n, 20n],
	G: [1000n ** 3n, 30n],
	T: [1000n ** 4n, 40n],
};

/** `10`, `10k` for thousands, `10Ki` for 1024 times as much. */
function wholeWithSize(text: string, isSigned: boolean): bigint {
	const { value, end } = leadingWhole(text, isSigned);
	const size = sizes[text[end] ?? ""];
	if (!size) {
		checkEnd(text, end);
		return value;
	}
	if (end + 1 === text.length) return value * size[0];
	const isBinary = text[end + 1] === "i";
	checkEnd(text, isBinary ? end + 2 : end + 1);
	return value << size[1];
}

const floatPattern = /^[+-]?(?:inf(?:inity)?|nan|(?:\d+\.?\d*|\.\d+)?(?:e[+-]?\d+)?)/i;

function floatOf(text: string): number {
	if (text === "") wrongText("CANNOT_PARSE_NUMBER", "Cannot read floating point value");
	const [found] = floatPattern.exec(text) ?? [""];
	checkEnd(text, found.length);
	if (/nan$/i.test(found)) return Number.NaN;
	if (/inf/i.test(found)) return found.startsWith("-") ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
	return Number(found);
}

/** The shortest text that gives the same number of 32 bits. */
function floatText(value: number): string {
	const single = Math.fround(value);
	if (Number.isNaN(single)) return "nan";
	if (!Number.isFinite(single)) return single > 0 ? "inf" : "-inf";
	for (let digits = 1; digits < 9; digits++) {
		const short = Number(single.toPrecision(digits));
		if (Math.fround(short) === single) return String(short).replace("+", "");
	}
	return String(Number(single.toPrecision(9))).replace("+", "");
}

/** Lengths of time are kept in microseconds of 64 bits: longer ones start again from zero. */
const microseconds: Readonly<Record<string, bigint>> = { Seconds: 1_000_000n, Milliseconds: 1000n };

function wholeText(type: string, value: bigint): string {
	if (type === "Int64") return String(BigInt.asIntN(64, value));
	const kept = BigInt.asUintN(64, value);
	const unit = microseconds[type];
	return String(unit === undefined ? kept : BigInt.asUintN(64, kept * unit) / unit);
}

const escapes: Readonly<Record<string, string>> = { "\b": "b", "\f": "f", "\n": "n", "\r": "r", "\t": "t", "\0": "0" };
const escaped: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(escapes).map(([character, name]) => [name, character]));

const quoted = (text: string): string => `'${text.replace(/[\b\f\n\r\t\0\\']/g, (character) => `\\${escapes[character] ?? character}`)}'`;

/** The form in which a map of texts is kept: `{'a':'b','c':'d'}`. */
export function mapText(pairs: readonly (readonly [string, string])[]): string {
	return `{${pairs.map(([key, value]) => `${quoted(key)}:${quoted(value)}`).join(",")}}`;
}

/** Reads `{'a':'b','c':'d'}`. No text is an empty map. */
export function mapOf(text: string): [string, string][] {
	if (text === "") return [];
	let at = 0;
	const skipSpace = (): void => {
		while (/\s/.test(text[at] ?? "")) at++;
	};
	const expect = (character: string): void => {
		if (text[at] !== character) {
			const rest = at < text.length ? `before: '${text.slice(at)}'` : "at end of stream";
			wrongText("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot parse input: expected '${character}' ${rest}`);
		}
		at++;
		skipSpace();
	};
	const readText = (): string => {
		const string = /'((?:[^'\\]|\\[\s\S]|'')*)'/y;
		string.lastIndex = at;
		const [found, inside = ""] = string.exec(text) ?? [];
		if (found === undefined) {
			expect("'");
			wrongText("CANNOT_PARSE_QUOTED_STRING", "Cannot parse quoted string: expected closing quote");
		}
		at += found.length;
		skipSpace();
		return inside.replace(/''|\\([\s\S])/g, (_, character: string | undefined) =>
			character === undefined ? "'" : (escaped[character] ?? character),
		);
	};
	const pairs: [string, string][] = [];
	expect("{");
	while (text[at] !== "}") {
		if (pairs.length > 0) expect(",");
		const key = readText();
		expect(":");
		pairs.push([key, readText()]);
	}
	return pairs;
}

/** The value of a setting that is given as text. */
export function valueFromText(type: string, text: string): string {
	switch (type) {
		case "Bool":
			if (text === "0" || /^false$/i.test(text)) return "0";
			if (text === "1" || /^true$/i.test(text)) return "1";
			throw new DbError("CANNOT_PARSE_BOOL", `Cannot parse bool from string '${text}'`);
		case "UInt64":
		case "Int64":
		case "Seconds":
		case "Milliseconds":
			return wholeText(type, wholeWithSize(text, type === "Int64"));
		case "MaxThreads":
			// What stands behind the number does not matter.
			return text.startsWith("auto") || text.startsWith("'auto") ? "0" : wholeText(type, leadingWhole(text, false).value);
		case "Float":
			return floatText(floatOf(text));
		case "Char":
			if (text.length <= 1) return text || "\0";
			throw new DbError("SIZE_OF_FIXED_STRING_DOESNT_MATCH", "A setting's value string has to be an exactly one character long");
		case "Map":
			return mapText(mapOf(text));
		default: {
			const choice = choices[type];
			if (!choice) return text;
			if (!choice.isList) return chosen(type, choice, text);
			const names = text.split(/[, ]/).filter((name) => name !== "");
			return [...new Set(names.map((name) => chosen(type, choice, name)))].join(",");
		}
	}
}

const typeNames: Readonly<Record<string, string>> = { Bool: "bool", Int64: "long", Float: "float" };

const largest: Readonly<Record<string, number>> = { Bool: 1, Int64: 2 ** 63 };

function fromNumber(type: string, value: number | bigint): string {
	if (typeof value === "bigint") return type === "Bool" ? (value === 0n ? "0" : "1") : wholeText(type, value);
	if (type === "Bool" && !Number.isFinite(value)) return "1";
	if (!Number.isFinite(value)) throw new DbError("CANNOT_CONVERT_TYPE", "Cannot convert infinite value to integer type");
	if (value > (largest[type] ?? 2 ** 64) || value < (type === "Int64" ? -(2 ** 63) : 0)) {
		throw new DbError("CANNOT_CONVERT_TYPE", "Cannot convert out of range floating point value to integer type");
	}
	return type === "Bool" ? (value === 0 ? "0" : "1") : wholeText(type, BigInt(Math.trunc(value)));
}

/** A constant of a query that is not a text. The type has the name that it has in errors, such as `uint64`. */
export interface SettingConstant {
	type: string;
	/** Undefined for NULL. */
	value: number | bigint | boolean | undefined;
}

/** The value of a setting that is given as a number, a flag or NULL. */
export function valueFromConstant(settingType: string, { type, value }: SettingConstant): string {
	switch (settingType) {
		case "Bool":
		case "UInt64":
		case "Int64":
		case "Seconds":
		case "Milliseconds":
		case "MaxThreads":
		case "Float": {
			if (value === undefined) {
				throw new DbError("CANNOT_CONVERT_TYPE", `Cannot convert NULL to ${typeNames[settingType] ?? "unsigned long"}`);
			}
			const number = typeof value === "boolean" ? BigInt(value) : value;
			return settingType === "Float" ? floatText(Number(number)) : fromNumber(settingType, number);
		}
		default:
			throw new DbError("BAD_GET", `Bad get: has ${type}, requested ${settingType === "Map" ? "Map" : "String"}`);
	}
}
