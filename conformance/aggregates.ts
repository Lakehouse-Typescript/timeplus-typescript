/**
 * Compares aggregate functions with a running Proton: types, results and the bytes of states, for one group and for many, also through
 * merges and from states that Proton has written.
 *
 *     node --experimental-strip-types conformance/aggregates.ts [part of a name …]
 */
import {
	type AggregateFunction,
	type AggregateFunctionType,
	createGroups,
	getAggregateFunction,
	stateTypeOf,
} from "../src/aggregates/index.ts";
import { type Column, type Value, VariantValue } from "../src/columns/index.ts";
import { ByteReader, ByteWriter } from "../src/common/bytes.ts";
import { DbError } from "../src/common/errors.ts";
import { Settings } from "../src/common/settings.ts";
import { formatSettingsFrom, getSerialization } from "../src/serialization/index.ts";
import { type DataType, parseType } from "../src/types/index.ts";
import { type Case, cases, labelOf } from "./aggregates-cases.ts";
import { reference } from "./reference.ts";

const format = formatSettingsFrom(new Settings());
const GROUPS = 7;
const PARTS = 3;

function parseParameters(text: string): Value[] {
	let at = 0;
	const value = (): Value => {
		if (text[at] === "'") {
			const end = /'((?:[^'\\]|\\.)*)'/y;
			end.lastIndex = at;
			const found = end.exec(text)!;
			at = end.lastIndex;
			return found[1]!.replace(/\\(.)/g, "$1");
		}
		if (text[at] === "[") {
			at++;
			const list = values("]");
			at++;
			return list;
		}
		const number = /[^,\])]+/y;
		number.lastIndex = at;
		const word = number.exec(text)![0].trim();
		at = number.lastIndex;
		if (word === "true" || word === "false") return word === "true";
		if (/^null$/i.test(word)) return null;
		if (/^-?inf$/.test(word)) return word === "inf" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
		if (/^-?\d+$/.test(word)) return Number.isSafeInteger(Number(word)) ? Number(word) : BigInt(word);
		return Number.isInteger(Number(word)) ? new VariantValue("float64", Number(word)) : Number(word);
	};
	const values = (end: string): Value[] => {
		const list: Value[] = [];
		while (at < text.length && text[at] !== end) {
			if (/[\s,]/.test(text[at]!)) at++;
			else list.push(value());
		}
		return list;
	};
	return values("");
}

function readRows(bytes: Uint8Array): { types: DataType[]; columns: Column[]; rows: number } {
	const input = new ByteReader(bytes);
	const count = input.varUInt();
	for (let i = 0; i < count; i++) input.string();
	const types = Array.from({ length: count }, () => parseType(input.string()));
	const builders = types.map((type) => type.builder());
	while (!input.atEnd) for (const [i, type] of types.entries()) getSerialization(type).readBinary(input, builders[i]!, format);
	const columns = builders.map((builder) => builder.finish());
	return { types, columns, rows: columns[0]?.size ?? 0 };
}

function resultBytes(aggregate: AggregateFunction, state: unknown): Uint8Array {
	const builder = aggregate.resultType.builder(1);
	aggregate.result(state, builder);
	return valueBytes(aggregate.resultType, builder.finish(), 0);
}

function valueBytes(type: DataType, column: Column, row: number): Uint8Array {
	const output = new ByteWriter();
	getSerialization(type).writeBinary(column, row, output, format);
	return output.copy();
}

/** The function whose bytes the states of a function have; that can be another one. */
const stateFunction = (aggregate: AggregateFunction): AggregateFunction => (stateTypeOf(aggregate) as AggregateFunctionType).function;

function bytesOfState(aggregate: AggregateFunction, state: unknown): Uint8Array {
	const output = new ByteWriter();
	stateFunction(aggregate).serialize(state, output);
	return output.copy();
}

/** Bytes in hex, where the sign of nan, which no arithmetic of JavaScript controls, is always the same. */
const hex = (bytes: Uint8Array): string =>
	Buffer.from(bytes).toString("hex").replaceAll("000000000000f8ff", "000000000000f87f").replaceAll("0000c0ff", "0000c07f");

interface Expected {
	readonly type: string;
	readonly value: Uint8Array;
	readonly state: Uint8Array;
}

class Mismatch extends Error {}

function short(text: string): string {
	return text.length > 400 ? `${text.slice(0, 400)}… (${text.length})` : text;
}

function check(what: string, ours: string, theirs: string): void {
	if (ours !== theirs) throw new Mismatch(`${what}\n    ours   ${short(ours)}\n    proton ${short(theirs)}`);
}

function text(type: DataType, bytes: Uint8Array): string {
	const builder = type.builder(1);
	try {
		getSerialization(type).readBinary(new ByteReader(bytes), builder, format);
		const output = new ByteWriter();
		getSerialization(type).writeText("quoted", builder.finish(), 0, output, format);
		return output.toString();
	} catch {
		return hex(bytes);
	}
}

/** Reads rows of `result, hex(state)`; the type of the result is in the head. */
function readExpected(bytes: Uint8Array): Expected[] {
	const input = new ByteReader(bytes);
	const count = input.varUInt();
	for (let i = 0; i < count; i++) input.string();
	const types = Array.from({ length: count }, () => input.string());
	const [resultType] = types as [string, string];
	const serialization = getSerialization(parseType(resultType));
	const rows: Expected[] = [];
	while (!input.atEnd) {
		const start = input.position;
		serialization.readBinary(input, serialization.type.builder(1), format);
		const value = input.bytes.slice(start, input.position);
		rows.push({ type: resultType, value, state: new Uint8Array(Buffer.from(input.string(), "hex")) });
	}
	return rows;
}

function decodeError(answer: string): { code: number; message: string } {
	const match =
		/^Code: (\d+)\. DB::\w*Exception: ([\s\S]*?)\.? \((\w+)\) \(version/.exec(answer) ??
		/^(?=std::exception\. Code: (\d+))([\s\S]*) \(version/.exec(answer);
	return match ? { code: Number(match[1]), message: match[2]!.replace(/\.?: While executing \w+$/, "") } : { code: -1, message: answer };
}

const errorText = (answer: string): string => Object.values(decodeError(answer)).join(" ");

/** The error of a step that should fail. */
function errorOf(step: () => unknown): string {
	try {
		step();
	} catch (error) {
		if (error instanceof DbError) return `${error.code} ${error.message.replace(/\.$/, "")}`;
		throw error;
	}
	return "none";
}

const stats = { cases: 0, checks: 0, failed: 0, errors: 0 };

async function run(one: Case): Promise<void> {
	const { name, parameters = "", args, rows = 200, settings = {} } = one;
	const stateBytes = one.noBytes ? () => new Uint8Array() : bytesOfState;
	const sorted = one.order ? ` ORDER BY ${one.order}` : "";
	const columns = args.map((arg, i) => `${arg} AS a${i}`);
	const list = args.map((_, i) => `a${i}`).join(", ");
	const source = `(SELECT ${[...columns, "number"].join(", ")} FROM numbers(${rows})${sorted})`;
	const params = parameters ? `(${parameters})` : "";
	const call = `${name}${params}(${list})`;
	const state = `${name}_state${params}(${list})`;
	const options = { max_threads: "1", max_block_size: "100000", compile_aggregate_expressions: "0", ...settings };
	const context = new Settings(Object.entries(settings));

	const data = await reference(`SELECT * FROM ${source}`, "RowBinaryWithNamesAndTypes", options);
	if (data.code !== 0) throw new Error(`Source: ${data.text}`);
	const { types, columns: values, rows: count } = readRows(data.bytes);
	const argumentTypes = types.slice(0, args.length);
	const inputs = values.slice(0, args.length).map((column) => (column.kind === "low_cardinality" ? decode(column) : column));
	const numbers = values[args.length]!;

	// the states of `_simple_state` are no states
	const bytesOf = name.endsWith("_simple_state") || one.noBytes ? "''" : `hex(${state})`;
	const whole = await reference(`SELECT ${call} AS r, ${bytesOf} AS s FROM ${source}`, "RowBinaryWithNamesAndTypes", options);
	let aggregate: AggregateFunction | undefined;
	let ours: unknown;
	let ourBytes: Uint8Array = new Uint8Array();
	const parsed = parseParameters(parameters);
	const all = new Uint32Array(count);
	let groups: ReturnType<typeof createGroups> | undefined;
	let result: Column | undefined;
	try {
		aggregate = getAggregateFunction(name, argumentTypes, parsed, context);
		groups = createGroups(aggregate);
		groups.ensure(1);
		groups.addToOne(0, inputs, 0, count);
		ours = groups.get(0);
		ourBytes = stateBytes(aggregate, ours);
		result = groups.results(new Uint32Array([0]));
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		stats.checks++;
		stats.errors++;
		check(
			"error",
			`${error.code} ${error.message.replace(/\.$/, "")}`,
			whole.code ? Object.values(decodeError(whole.text)).join(" ") : whole.text.slice(0, 100),
		);
		return;
	}
	if (whole.code !== 0) {
		check("error", "none", whole.text);
		return;
	}
	const [expected] = readExpected(whole.bytes) as [Expected];
	const type = aggregate.resultType;
	const isSimple = name.endsWith("_simple_state");
	const hasBytes = !isSimple && !one.noBytes;
	const compare = (what: string, value: Uint8Array, bytes: Uint8Array | undefined, theirs: Expected) => {
		stats.checks++;
		if (hex(value) !== hex(theirs.value)) check(`${what}: result`, text(type, value), text(type, theirs.value));
		if (hex(value) !== hex(theirs.value)) check(`${what}: bytes of the result`, hex(value), hex(theirs.value));
		if (bytes && !one.anyState && hasBytes) check(`${what}: state`, hex(bytes), hex(theirs.state));
	};
	check("type", type.name, expected.type);
	compare("one group", valueBytes(type, result, 0), ourBytes, expected);

	// a state gives the same result again, also in a copy, and can be read back
	if (!one.once) compare("again", resultBytes(aggregate, ours), undefined, expected);

	const input = new ByteReader(!hasBytes ? stateBytes(aggregate, ours) : expected.state);
	let read: unknown;
	let refusal = "";
	try {
		read = stateFunction(aggregate).deserialize(input);
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		refusal = `${error.code} ${error.message}`;
	}
	if (!refusal && !one.noBytes) {
		check("bytes left of the state", String(input.remaining), String(one.bytesLeft ?? 0));
		check("copied state", hex(stateBytes(aggregate, aggregate.clone(read))), hex(stateBytes(aggregate, read)));
	}
	if (hasBytes && !one.noMerge && expected.state.length < 100000) {
		// a state that was read may be laid out in another way
		const typeName = getAggregateFunction(`${name}_state`, argumentTypes, parsed, context).resultType.name;
		const theirs = await reference(
			`WITH cast(unhex('${Buffer.from(expected.state).toString("hex")}') AS ${typeName}) AS s SELECT finalize_aggregation(s), hex(s)`,
			"RowBinaryWithNamesAndTypes",
			{ ...options, max_query_size: "1000000" },
		);
		// Proton cannot read the name that it gives to states of `_resample`
		if (theirs.code === 63) return;
		if (theirs.code !== 0 || refusal) {
			check("reading of the state", refusal || errorOf(() => parseType(typeName)), theirs.code ? errorText(theirs.text) : "none");
			return;
		}
		// Proton copies the state by a merge into an empty one before it gives the result
		const { function: reader } = parseType(typeName) as AggregateFunctionType;
		const copy = reader.create();
		reader.merge(copy, reader.deserialize(new ByteReader(expected.state)));
		const readBytes = stateBytes(aggregate, read);
		compare("read state", resultBytes(reader, copy), readBytes, readExpected(theirs.bytes)[0]!);
	}

	const grouped = await reference(
		`SELECT ${call} AS r, ${bytesOf} AS s FROM ${source} GROUP BY to_uint16(number % ${GROUPS}) AS k ORDER BY k`,
		"RowBinaryWithNamesAndTypes",
		options,
	);
	for (let row = 0; row < count; row++) all[row] = Number((numbers.get(row) as bigint) % BigInt(GROUPS));
	const several = createGroups(aggregate);
	several.ensure(GROUPS);
	several.add(all, inputs, 0, count);
	if (grouped.code !== 0) {
		check(
			"GROUP BY",
			errorOf(() => several.results(Uint32Array.from({ length: Math.min(count, GROUPS) }, (_, i) => i))),
			errorText(grouped.text),
		);
		return;
	}
	const many = readExpected(grouped.bytes);
	const present = Uint32Array.from(many.keys());
	const bytesOfGroups = Array.from(present, (group) => stateBytes(aggregate, several.get(group)));
	const results = several.results(present);
	const single = Array.from({ length: GROUPS }, () => aggregate.create());
	for (let row = 0; row < count; row++) aggregate.add(single[all[row]!]!, inputs, row);
	for (const [group, theirs] of many.entries()) {
		compare(`group ${group}`, valueBytes(type, results, group), bytesOfGroups[group], theirs);
		const bytes = stateBytes(aggregate, single[group]);
		compare(`row by row, group ${group}`, resultBytes(aggregate, single[group]), bytes, theirs);
	}

	if (isSimple || one.noMerge) return;
	const merged = await reference(
		`SELECT ${name}_merge${params}(s) AS r, ${one.noBytes ? "''" : `hex(${name}_merge_state${params}(s))`} AS h FROM ` +
			`(SELECT ${state} AS s FROM ${source} GROUP BY to_uint16(number % ${PARTS}) AS k ORDER BY k)`,
		"RowBinaryWithNamesAndTypes",
		options,
	);
	const parts = Array.from({ length: PARTS }, () => aggregate.create());
	for (let row = 0; row < count; row++) aggregate.add(parts[Number((numbers.get(row) as bigint) % BigInt(PARTS))]!, inputs, row);
	// writing a state can change how it lies in memory
	const before = parts.map((part) => hex(stateBytes(aggregate, aggregate.clone(part))));
	const sum = aggregate.create();
	const target = createGroups(aggregate);
	target.ensure(1);
	const used = parts.filter((_, i) => i < count);
	for (const part of used) {
		aggregate.merge(sum, part);
		target.merge(0, part);
	}
	if (merged.code !== 0) {
		check(
			"merged",
			errorOf(() => resultBytes(aggregate, sum)),
			errorText(merged.text),
		);
		return;
	}
	const [together] = readExpected(merged.bytes) as [Expected];
	const sumBytes = stateBytes(aggregate, sum);
	compare("merged", resultBytes(aggregate, sum), sumBytes, together);
	const targetBytes = stateBytes(aggregate, target.get(0));
	compare("merged groups", valueBytes(type, target.results(new Uint32Array([0])), 0), targetBytes, together);
	for (const [i, part] of parts.entries()) check("state after a merge", hex(stateBytes(aggregate, part)), before[i]!);
}

function decode(column: Column): Column {
	return (column as unknown as { decode(): Column }).decode();
}

const wanted = process.argv.slice(2);
const failures = new Map<string, number>();
for (const one of cases()) {
	const title = `${one.name}${one.parameters ? `(${one.parameters})` : ""}(${one.args.map(labelOf).join(", ")}) rows ${one.rows ?? 200}`;
	if (wanted.length > 0 && !wanted.some((part) => (part.startsWith("=") ? one.name === part.slice(1) : one.name.includes(part)))) continue;
	stats.cases++;
	try {
		await run(one);
	} catch (error) {
		stats.failed++;
		const seen = failures.get(one.name) ?? 0;
		failures.set(one.name, seen + 1);
		if (seen < 3) console.log(`${title}\n  ${error instanceof Mismatch ? error.message : ((error as Error).stack ?? error)}`);
	}
}
console.log(stats, failures.size > 0 ? [...failures].map(([name, count]) => `${name}: ${count}`).join(", ") : "");
