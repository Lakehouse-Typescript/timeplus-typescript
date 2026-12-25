import { type Column, ColumnObject, comparePaths, dynamicTypesLimit, JsonObjectValue, type Value } from "../columns/index.ts";
import { type ByteString, decodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { DataType, quoteIfNeeded, quoteName } from "./data-type.ts";

const defaultMaxPaths = 1024;
const defaultMaxTypes = 32;

export interface JsonTypeOptions {
	readonly typedPaths?: Iterable<[ByteString, DataType]>;
	/** Paths that are left out, with everything below them. */
	readonly skipPaths?: Iterable<ByteString>;
	/** Paths that match one of these regular expressions as a whole are left out too. */
	readonly skipPatterns?: Iterable<ByteString>;
	readonly maxPaths?: number;
	readonly maxTypes?: number;
}

/** A regular expression in the syntax of RE2 that has to match all of a text. */
function wholeMatch(pattern: ByteString): RegExp {
	let source = decodeUtf8(pattern);
	let flags = "";
	const options = /^\(\?([ims]+)\)/.exec(source);
	if (options) {
		flags = options[1]!;
		source = source.slice(options[0].length);
	}
	source = source.replaceAll("(?P<", "(?<").replace(/\\z$/, "").replace(/^\\A/, "");
	try {
		return new RegExp(`^(?:${source})$`, flags);
	} catch (error) {
		const reason = error instanceof Error ? error.message.replace(/^.*: /, "") : String(error);
		throw new DbError("CANNOT_COMPILE_REGEXP", `Invalid regexp '${pattern}': ${regexpError(pattern, reason)}`);
	}
}

/** The words of RE2 for a mistake in a regular expression. */
function regexpError(pattern: string, reason: string): string {
	if (/Unterminated group/.test(reason)) return `missing ): ${pattern}`;
	if (/Unmatched '\)'/.test(reason)) return `unexpected ): ${pattern}`;
	if (/Unterminated character class/.test(reason)) return `missing ]: ${pattern.slice(pattern.lastIndexOf("["))}`;
	if (/Nothing to repeat/.test(reason)) return `no argument for repetition operator: ${/[*+?]+/.exec(pattern)?.[0] ?? ""}`;
	if (/\\ at end/.test(reason)) return "trailing \\";
	return `${reason}: ${pattern}`;
}

/** Objects whose values have a column for each path: `json(max_dynamic_paths=10, a.b uint32, SKIP c)`. */
export class JsonType extends DataType {
	readonly id = "json";
	readonly name: string;
	/** Sorted by path. */
	readonly typedPaths: ReadonlyMap<ByteString, DataType>;
	readonly skipPaths: readonly ByteString[];
	readonly skipPatterns: readonly ByteString[];
	/** How many paths without a type have columns of their own. */
	readonly maxPaths: number;
	readonly maxTypes: number;
	private readonly patterns: readonly RegExp[];

	constructor({
		typedPaths = [],
		skipPaths = [],
		skipPatterns = [],
		maxPaths = defaultMaxPaths,
		maxTypes = defaultMaxTypes,
	}: JsonTypeOptions = {}) {
		super();
		this.typedPaths = new Map([...typedPaths].sort((a, b) => comparePaths(a[0], b[0])));
		this.skipPaths = [...new Set(skipPaths)].sort(comparePaths);
		this.skipPatterns = [...skipPatterns].sort(comparePaths);
		this.maxPaths = maxPaths;
		this.maxTypes = maxTypes;
		this.patterns = this.skipPatterns.map(wholeMatch);
		for (const [path, type] of this.typedPaths) this.checkNotSkipped(path, type);
		const args = [
			...(maxTypes === defaultMaxTypes ? [] : [`max_dynamic_types=${maxTypes}`]),
			...(maxPaths === defaultMaxPaths ? [] : [`max_dynamic_paths=${maxPaths}`]),
			...Array.from(this.typedPaths, ([path, type]) => `${quoteIfNeeded(path)} ${type.name}`),
			...this.skipPaths.map((path) => `SKIP ${quoteIfNeeded(path)}`),
			...this.skipPatterns.map((pattern) => `SKIP REGEXP ${quoteName(pattern)}`),
		];
		this.name = args.length > 0 ? `json(${args.join(", ")})` : "json";
	}

	override equals(other: DataType): boolean {
		return (
			other instanceof JsonType &&
			this.maxPaths === other.maxPaths &&
			this.maxTypes === other.maxTypes &&
			this.typedPaths.size === other.typedPaths.size &&
			Array.from(this.typedPaths).every(
				([path, type]) => other.typedPaths.get(path) !== undefined && type.equals(other.typedPaths.get(path)!),
			) &&
			String(this.skipPaths) === String(other.skipPaths) &&
			String(this.skipPatterns) === String(other.skipPatterns)
		);
	}

	private checkNotSkipped(path: ByteString, type: DataType): void {
		const start = `Path '${path}' is specified with the data type ('${type.name}') and matches the`;
		const prefix = this.skipPaths.find((skipped) => path.startsWith(skipped));
		if (prefix !== undefined) throw new DbError("BAD_ARGUMENTS", `${start} SKIP path prefix '${prefix}'`);
		const pattern = this.skipPatterns[this.patterns.findIndex((candidate) => candidate.test(decodeUtf8(path)))];
		if (pattern !== undefined) throw new DbError("BAD_ARGUMENTS", `${start} SKIP REGEXP '${pattern}'`);
	}

	/** True if one of the `SKIP REGEXP` matches the path. */
	matchesSkipPattern(path: ByteString): boolean {
		return this.patterns.length > 0 && this.patterns.some((pattern) => pattern.test(decodeUtf8(path)));
	}

	/** The type of objects inside of arrays: with fewer paths, and without the rest of what this type says. */
	get nestedObjects(): JsonType {
		return new JsonType({ maxPaths: Math.floor(this.maxPaths / 4), maxTypes: Math.floor(this.maxTypes / 2) });
	}

	createColumn(): Column {
		const typed = Array.from(this.typedPaths, ([path, type]): [ByteString, Column] => [path, type.createColumn()]);
		return ColumnObject.empty(typed, this);
	}

	defaultValue(): Value {
		return new JsonObjectValue(new Map());
	}
}

export const isJson = (type: DataType): type is JsonType => type instanceof JsonType;

/** The largest `max_dynamic_paths` that a type may ask for. */
export const maxPathsLimit = 1_000_000;
export { dynamicTypesLimit };
