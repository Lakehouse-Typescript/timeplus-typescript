/**
 * Runs functions both here and on a running Proton and compares types, values and errors. To be used by scripts for groups of functions:
 *
 *     import "../src/functions/dates/index.ts";
 *     import { column, constant, FunctionComparer, randomColumn } from "./functions.ts";
 *
 *     const comparer = new FunctionComparer();
 *     await comparer.compare("add_days", [column("date", ["'2020-01-01'", "'2105-01-01'"]), column("int32", ["1", "-1"])]);
 *     await comparer.compare("add_days", [randomColumn("datetime64(3)", 100), constant("5::int8")]);
 *     comparer.report();
 *
 * Values are SQL literals. The server converts them and sends them back together with the result, so nothing else of the engine is needed.
 */
import { type Column, ColumnConst, JsonObjectValue, type Value, VariantValue } from "../src/columns/index.ts";
import { decodeUtf8 } from "../src/common/bstr.ts";
import { DbError, toDbError } from "../src/common/errors.ts";
import { Settings } from "../src/common/settings.ts";
import { type Argument, executeFunction, type FunctionContext, findFunction, resolveReturnType } from "../src/functions/function.ts";
import { LowCardinalityType, parseType, setServerTimeZone } from "../src/types/index.ts";
import { type AnswerColumn, readAnswer } from "./binary-values.ts";
import { randomLiterals } from "./random-values.ts";
import { reference } from "./reference.ts";

// The same as on the server to compare with.
setServerTimeZone("Etc/UTC");

export type Input = { type: string; values: readonly string[] } | { sql: string };

/** An argument with a value for each row, as SQL literals. */
export const column = (type: string, values: readonly string[]): Input => ({ type, values });
/** An argument that is a constant expression. */
export const constant = (sql: string): Input => ({ sql });
export const randomColumn = (type: string, rows = 50): Input => column(type, randomLiterals(type, rows));

export interface CompareOptions {
	/** How the call looks in SQL, if it is not `name(a, b, …)`. */
	call?: (args: readonly string[]) => string;
	/** Largest relative difference of floats that counts as equal. */
	tolerance?: number;
	settings?: Record<string, string>;
	/** Do not compare the texts of errors, only their codes. */
	ignoreMessages?: boolean;
	/** How many rows to look at one by one if one of them has an error; all if absent. */
	errorRows?: number;
	/** Changes a value of the result before it is compared, for example to sort an array. */
	normalize?: (value: Value) => Value;
}

export function makeContext(settings: Record<string, string> = {}): FunctionContext {
	return {
		settings: new Settings(Object.entries(settings)),
		queryStart: BigInt(Date.now()) * 1_000_000n,
		timeZone: "Etc/UTC",
		currentDatabase: "default",
		currentUser: "proton",
		queryId: "query",
		storage: new Map(),
	};
}

/** The message of an error of the server, without its frame and without the notes about where it happened. */
export function errorMessage(text: string): string {
	const message = /DB::(?:Parsing)?Exception: ([\s\S]*?)\.? \([A-Z0-9_]+\) \(version/.exec(text)?.[1] ?? text.trim();
	return message.replace(/: (?:While processing|while executing 'FUNCTION|While in|In scope) [\s\S]*$/, "").replace(/\.$/, "");
}

export function showValue(value: Value): string {
	if (typeof value === "string") return JSON.stringify(decodeUtf8(value));
	if (Array.isArray(value)) return `[${value.map(showValue).join(", ")}]`;
	if (value instanceof VariantValue) return `${value.type}:${showValue(value.value)}`;
	if (value instanceof JsonObjectValue) return `{${Array.from(value.paths, ([path, inner]) => `${path}: ${showValue(inner)}`).join(", ")}}`;
	return Object.is(value, -0) ? "-0" : String(value);
}

export function sameValue(a: Value, b: Value, tolerance = 0): boolean {
	if (Object.is(a, b)) return true;
	// 0 and -0 stay different.
	if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= tolerance * Math.max(Math.abs(a), Math.abs(b)) && a !== b;
	if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameValue(item, b[i]!, tolerance));
	if (a instanceof VariantValue && b instanceof VariantValue) return a.type === b.type && sameValue(a.value, b.value, tolerance);
	if (a instanceof JsonObjectValue && b instanceof JsonObjectValue) {
		// The server also sends the paths that only other rows have.
		const [ours, theirs] = [a, b].map((object) => [...object.paths].filter(([, inner]) => inner !== null).flat()) as [Value[], Value[]];
		return sameValue(ours, theirs, tolerance);
	}
	return false;
}

type Outcome = { type: string; values: Value[] } | { error: DbError };

export class FunctionComparer {
	/** Rows and errors that were compared. */
	compared = 0;
	failures = 0;
	readonly #limit: number;
	readonly #byFunction = new Map<string, number>();

	/** `limit` is how many differences are printed. */
	constructor(limit = 30) {
		this.#limit = limit;
	}

	#fail(name: string, message: string): void {
		this.failures++;
		this.#byFunction.set(name, (this.#byFunction.get(name) ?? 0) + 1);
		if (this.failures <= this.#limit) console.log(message);
	}

	report(): void {
		const byFunction = [...this.#byFunction].map(([name, count]) => `${name}: ${count}`).join(", ");
		console.log(`${this.compared} compared, ${this.failures} differ${byFunction && ` (${byFunction})`}`);
	}

	async compare(name: string, inputs: readonly Input[], options: CompareOptions = {}): Promise<void> {
		const columns = inputs.map((input, i) => ({ input, name: `c${i + 1}` }));
		const rows = Math.max(1, ...inputs.map((input) => ("values" in input ? input.values.length : 1)));
		const args = columns.map(({ input, name }) => ("sql" in input ? input.sql : name));
		const call = options.call ? options.call(args) : `${name}(${args.join(", ")})`;
		const source = this.#source(columns, rows);
		const settings = { ...options.settings };
		const answer = await reference(`SELECT ${[...args, call].join(", ")}${source}`, "RowBinaryWithNamesAndTypes", settings);
		if (answer.code === 0) {
			const all = readAnswer(answer.bytes);
			const theirs = all.pop()!;
			this.#check(name, call, inputs, all, { type: theirs.type.name, values: theirs.values }, options);
			return;
		}
		if (rows > 1) {
			// Some row has an error: look at each of them.
			const single = Array.from({ length: rows }, (_, row) =>
				inputs.map((input) => ("values" in input ? { type: input.type, values: [input.values[row % input.values.length]!] } : input)),
			);
			// Wrong types and numbers of arguments are wrong for all of them.
			const isAboutTypes = [35, 42, 43].includes(answer.code);
			single.length = Math.min(rows, options.errorRows ?? (isAboutTypes ? 1 : rows));
			for (let i = 0; i < single.length; i += 8) await Promise.all(single.slice(i, i + 8).map((one) => this.compare(name, one, options)));
			return;
		}
		const given =
			args.length === 0
				? { code: 0, bytes: undefined, text: "" }
				: await reference(`SELECT ${args.join(", ")}${source}`, "RowBinaryWithNamesAndTypes", settings);
		if (given.code !== 0) throw new Error(`Wrong arguments of ${name}: ${given.text}`);
		const error = { code: answer.code, message: errorMessage(answer.text) } as DbError;
		this.#check(name, call, inputs, given.bytes ? readAnswer(given.bytes) : [], { error }, options);
	}

	#source(columns: readonly { input: Input; name: string }[], rows: number): string {
		const real = columns.filter(({ input }) => "values" in input) as { input: { type: string; values: string[] }; name: string }[];
		if (real.length === 0) return "";
		// Nulls cannot be put into low_cardinality columns directly.
		const plain = real.map(({ input }) => {
			const type = parseType(input.type);
			return type instanceof LowCardinalityType ? type.nested.name : undefined;
		});
		// The elements of a lone tuple would be taken for columns, so another column stands next to it.
		const lonely = real.length === 1 && real[0]!.input.type.startsWith("tuple");
		const structure = real.map(({ input, name }, i) => `${name} ${plain[i] ?? input.type}`).join(", ") + (lonely ? ", filler uint8" : "");
		const lines = Array.from(
			{ length: rows },
			(_, row) => `(${real.map(({ input }) => input.values[row % input.values.length]).join(", ")}${lonely ? ", 0" : ""})`,
		);
		const values = `values('${structure.replace(/[\\']/g, "\\$&")}', ${lines.join(", ")})`;
		if (plain.every((type) => type === undefined)) return ` FROM ${values}`;
		const casts = real.map(({ input, name }, i) =>
			plain[i] ? `CAST(${name}, '${input.type.replace(/[\\']/g, "\\$&")}') AS ${name}` : name,
		);
		return ` FROM (SELECT ${casts.join(", ")} FROM ${values})`;
	}

	#run(name: string, inputs: readonly Input[], given: readonly AnswerColumn[], rows: number, options: CompareOptions): Outcome {
		const context = makeContext(options.settings);
		try {
			const definition = findFunction(name);
			if (!definition) return { error: new DbError("UNKNOWN_FUNCTION", `Unknown function ${name}`) };
			const single = (column: Column) => column.slice(0, 1);
			const infos = given.map(({ name, type, column }, i) => ({ name, type, constant: "sql" in inputs[i]! ? single(column) : undefined }));
			const type = resolveReturnType(definition, infos, context);
			const args = given.map(({ name, type, column }, i): Argument => {
				return { name, type, column: "sql" in inputs[i]! ? new ColumnConst(single(column), rows) : column };
			});
			const result = executeFunction(definition, args, type, rows, context);
			if (result.size !== rows) throw new Error(`${result.size} rows instead of ${rows}`);
			return { type: type.name, values: result.toArray() };
		} catch (error) {
			if (!(error instanceof DbError)) console.log(`${name}:`, error);
			return { error: toDbError(error) };
		}
	}

	#check(
		name: string,
		call: string,
		inputs: readonly Input[],
		given: readonly AnswerColumn[],
		theirs: Outcome,
		options: CompareOptions,
	): void {
		const rows = "values" in theirs ? theirs.values.length : 1;
		const ours = this.#run(name, inputs, given, rows, options);
		const types = given.map((column) => column.type.name).join(", ");
		const show = (outcome: Outcome, row: number) =>
			"error" in outcome ? `error ${outcome.error.code}: ${outcome.error.message}` : `${outcome.type} ${showValue(outcome.values[row]!)}`;
		const differ = (row: number) => {
			const values = given.map((column) => showValue(column.values[row]!)).join(", ");
			this.#fail(name, `${call} with (${types}) = (${values})\n  proton ${show(theirs, row)}\n  here   ${show(ours, row)}`);
		};
		this.compared += rows;
		if ("error" in theirs || "error" in ours) {
			const same = "error" in theirs && "error" in ours && theirs.error.code === ours.error.code;
			const message = "error" in ours ? decodeUtf8(ours.error.message).replace(/\.$/, "") : "";
			if (!same || (!options.ignoreMessages && message !== (theirs as { error: DbError }).error.message)) differ(0);
			return;
		}
		if (theirs.type !== ours.type) {
			differ(0);
			return;
		}
		const normalize = options.normalize ?? ((value: Value) => value);
		for (let row = 0; row < rows; row++) {
			if (!sameValue(normalize(theirs.values[row]!), normalize(ours.values[row]!), options.tolerance)) differ(row);
		}
	}
}
