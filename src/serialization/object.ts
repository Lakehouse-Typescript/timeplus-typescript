import {
	type Column,
	type ColumnBuilder,
	ColumnObject,
	type ColumnStatistics,
	type ColumnVariant,
	comparePaths,
	emptyDynamic,
	type ObjectBuilder,
	type VariantBuilder,
} from "../columns/index.ts";
import { type ByteString, bytesToString, stringToBytes } from "../common/bstr.ts";
import { type ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { ArrayType, DynamicType, type JsonType, TupleType, types } from "../types/index.ts";
import { BaseSerialization } from "./base.ts";
import { readDynamicValue, type SerializationLookup, writeDynamicValue } from "./dynamic.ts";
import type { FormatSettings } from "./format-settings.ts";
import { JsonDocument } from "./json-document.ts";
import { defaultInsertOptions, type JsonInserter, jsonInserter, startsWithSkipped } from "./json-extract.ts";
import { type PieceOfBytes, readCsvString, readEscaped, readJsonBrackets, readQuoted, readRest, readUntilTab } from "./read-text.ts";
import type { BulkReadOptions, BulkWriteOptions, Substream, SubstreamPath, TextMode } from "./serialization.ts";
import { writeCsvString, writeEscaped, writeJsonString, writeQuoted, writeXmlText } from "./write-text.ts";

const structureStream: Substream = { kind: "object_structure" };
const dataStream: Substream = { kind: "object_data" };
const sharedDataStream: Substream = { kind: "object_shared_data" };
const typedPathStream = (name: ByteString): Substream => ({ kind: "object_typed_path", name });
const dynamicPathStream = (name: ByteString): Substream => ({ kind: "object_dynamic_path", name });

/** Versions of the structure. The first one has the number of paths twice, and in the second one the objects are text. */
const version1 = 0n;
const textVersion = 1n;
const version2 = 2n;

const sharedDataType = new ArrayType(new TupleType([types.string, types.string], ["paths", "values"]));
const dynamicType = new DynamicType();

/** How many paths of the shared data the statistics can have. */
const sharedStatisticsLimit = 10_000;

interface State {
	/** True if the objects are written as text. */
	readonly asText: boolean;
	/** Paths without a type. */
	readonly paths: readonly ByteString[];
	/** The states of the parts. */
	readonly states: readonly unknown[];
}

interface WriteState extends State {
	readonly counts?: number[] | undefined;
	readonly shared?: Map<ByteString, number>;
}

interface ReadState extends State {
	readonly statistics: ColumnStatistics | undefined;
}

const writers: Partial<Record<TextMode, typeof writeEscaped>> = {
	escaped: writeEscaped,
	quoted: writeQuoted,
	csv: writeCsvString,
	xml: writeXmlText,
};

function writeStatistics(output: ByteWriter, counts: readonly number[], shared: ReadonlyMap<ByteString, number>): void {
	for (const count of counts) output.varUInt(count);
	output.varUInt(shared.size);
	for (const [path, count] of shared) {
		output.string(path);
		output.varUInt(count);
	}
}

function countShared({ sharedData, sharedPaths }: ColumnObject, start: number, end: number, counts: Map<ByteString, number>): void {
	for (let i = sharedData.offsets[start]!; i < sharedData.offsets[end]!; i++) {
		const path = sharedPaths.get(i);
		const known = counts.get(path);
		if (known !== undefined) counts.set(path, known + 1);
		else if (counts.size < sharedStatisticsLimit) counts.set(path, 1);
	}
}

function countValues({ discriminators }: ColumnVariant, start: number, end: number): number {
	let count = 0;
	for (let row = start; row < end; row++) if (discriminators[row] !== 255) count++;
	return count;
}

const duplicate = (path: ByteString): DbError =>
	new DbError(
		"INCORRECT_DATA",
		`Found duplicated path during binary deserialization of JSON type: ${path}. You can enable setting type_json_skip_duplicated_paths to skip duplicated paths during insert`,
	);

/** Objects with a column for each path. */
export class ObjectSerialization extends BaseSerialization {
	declare readonly type: JsonType;
	readonly #lookup: SerializationLookup;
	readonly #typed: ReadonlyMap<ByteString, BaseSerialization>;
	readonly #dynamic: BaseSerialization;
	readonly #sharedData: BaseSerialization;
	#insert: JsonInserter | undefined;
	readonly #document = new JsonDocument();

	constructor(type: JsonType, lookup: SerializationLookup) {
		super(type);
		this.#lookup = lookup;
		this.#typed = new Map(Array.from(type.typedPaths, ([path, inner]) => [path, lookup(inner)]));
		this.#dynamic = lookup(dynamicType);
		this.#sharedData = lookup(sharedDataType);
	}

	/** Goes through the parts of a column in the order in which they are written. */
	#parts(
		path: SubstreamPath,
		paths: readonly ByteString[],
		visit: (part: BaseSerialization, path: SubstreamPath, name: ByteString, index: number) => void,
	): void {
		let index = 0;
		for (const [name, serialization] of this.#typed) visit(serialization, [...path, dataStream, typedPathStream(name)], name, index++);
		for (const name of paths) visit(this.#dynamic, [...path, dataStream, dynamicPathStream(name)], name, index++);
		visit(this.#sharedData, [...path, dataStream, sharedDataStream], "", index);
	}

	/** The column of part `index` of those that {@link #parts} visits. */
	#columnOf(column: ColumnObject, name: ByteString, index: number): Column {
		if (index < this.#typed.size) return column.typedPaths.get(name)!;
		return index < this.#typed.size + column.dynamicPaths.size ? column.dynamicPaths.get(name)! : column.sharedData;
	}

	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void {
		visit([...path, structureStream]);
		const object = column as ColumnObject | undefined;
		this.#parts(path, [...(object?.dynamicPaths.keys() ?? [])], (part, inner, name, index) => {
			part.streams(inner, visit, object && this.#columnOf(object, name, index));
		});
	}

	override writePrefix(source: Column, path: SubstreamPath, options: BulkWriteOptions): unknown {
		const column = source as ColumnObject;
		const output = options.stream([...path, structureStream]);
		if (!output)
			throw new DbError("LOGICAL_ERROR", "Missing stream for Object column structure during serialization of binary bulk state prefix");
		const asText = options.native && options.format.native.writeJsonAsString;
		output.u64(asText ? textVersion : options.objectVersion1 ? version1 : version2);
		if (asText) return { asText, paths: [], states: [] } satisfies WriteState;
		const paths = [...column.dynamicPaths.keys()];
		if (options.objectVersion1) output.varUInt(paths.length);
		output.varUInt(paths.length);
		for (const name of paths) output.string(name);
		if (options.statistics === "prefix") {
			const { statistics } = column;
			if (statistics?.source === "merge") {
				writeStatistics(
					output,
					paths.map((name) => statistics.values.get(name) ?? 0),
					statistics.shared,
				);
			} else {
				const shared = new Map<ByteString, number>();
				countShared(column, 0, column.size, shared);
				writeStatistics(
					output,
					paths.map((name) => countValues(column.dynamicPaths.get(name)!, 0, column.size)),
					shared,
				);
			}
		}
		const states: unknown[] = [];
		this.#parts(path, paths, (part, inner, name, index) => {
			states.push(part.writePrefix(this.#columnOf(column, name, index), inner, options));
		});
		return {
			asText,
			paths,
			states,
			counts: options.statistics === "prefix" ? undefined : paths.map(() => 0),
			shared: new Map(),
		} satisfies WriteState;
	}

	writeBulk(source: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const column = source as ColumnObject;
		const { asText, paths, states, counts, shared } = state as WriteState;
		if (asText) {
			const output = options.stream([...path, dataStream]);
			if (!output) return;
			const text = new ByteWriter();
			for (let row = start; row < end; row++) {
				text.clear();
				this.#writeObject(column, row, text, options.format);
				output.varUInt(text.length);
				output.append(text.view());
			}
			return;
		}
		if (column.dynamicPaths.size !== paths.length) {
			throw new DbError(
				"LOGICAL_ERROR",
				`Mismatch of number of dynamic paths in Object. Expected: ${paths.length}, Got: ${column.dynamicPaths.size}`,
			);
		}
		this.#parts(path, paths, (part, inner, name, index) => {
			const values = this.#columnOf(column, name, index);
			if (!values) {
				throw new DbError(
					"LOGICAL_ERROR",
					`Dynamic structure mismatch for Object column: dynamic path '${name}' is not found in the column`,
				);
			}
			part.writeBulk(values, start, end, inner, options, states[index]);
		});
		if (!counts || !shared) return;
		paths.forEach((name, i) => {
			counts[i]! += countValues(column.dynamicPaths.get(name)!, start, end);
		});
		countShared(column, start, end, shared);
	}

	override writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const { asText, paths, states, counts, shared } = state as WriteState;
		if (asText) return;
		if (options.statistics === "suffix" && counts && shared) {
			const output = options.stream([...path, structureStream]);
			if (output) writeStatistics(output, counts, shared);
		}
		this.#parts(path, paths, (part, inner, _name, index) => {
			part.writeSuffix(inner, options, states[index]);
		});
	}

	override readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown {
		const input = options.stream([...path, structureStream]);
		if (!input) return undefined;
		const version = input.u64();
		if (version > version2) throw new DbError("INCORRECT_DATA", "Invalid version for Object structure serialization.");
		if (version === textVersion) return { asText: true, paths: [], states: [], statistics: undefined } satisfies ReadState;
		if (version === version1) input.varUInt();
		const paths = Array.from({ length: input.varUInt() }, () => input.string());
		let statistics: ColumnStatistics | undefined;
		if (options.readStatistics) {
			const values = new Map(paths.map((name) => [name, input.varUInt()]));
			const shared = new Map(Array.from({ length: input.varUInt() }, () => [input.string(), input.varUInt()]));
			statistics = { source: "read", values, shared };
		}
		const states: unknown[] = [];
		this.#parts(path, paths, (part, inner) => {
			states.push(part.readPrefix(inner, options));
		});
		return { asText: false, paths, states, statistics } satisfies ReadState;
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column {
		if (!state) return this.type.createColumn();
		const { asText, paths, states, statistics } = state as ReadState;
		if (asText) {
			const input = options.stream([...path, dataStream]);
			const builder = this.type.createColumn().builder(rows);
			for (let row = 0; input && row < rows && !input.atEnd; row++) this.#insertText(stringPiece(input), builder, options.format, true);
			return builder.finish();
		}
		const columns: [ByteString, Column][] = [];
		this.#parts(path, paths, (part, inner, name, index) => {
			columns.push([name, part.readBulk(rows, inner, options, states[index])]);
		});
		const [, sharedData] = columns.pop()!;
		return new ColumnObject(
			columns.slice(0, this.#typed.size),
			columns.slice(this.#typed.size) as [ByteString, ColumnVariant][],
			sharedData as ColumnObject["sharedData"],
			this.type,
			statistics,
		);
	}

	writeBinary(source: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const column = source as ColumnObject;
		if (settings.binary.writeJsonAsString) {
			const text = new ByteWriter();
			this.#writeObject(column, row, text, settings);
			output.varUInt(text.length);
			output.append(text.view());
			return;
		}
		const { typedPaths, dynamicPaths, sharedData, sharedPaths, sharedValues } = column;
		output.varUInt(typedPaths.size + dynamicPaths.size + sharedData.lengthAt(row));
		for (const [path, values] of typedPaths) {
			output.string(path);
			this.#typed.get(path)!.writeBinary(values, row, output, settings);
		}
		for (const [path, values] of dynamicPaths) {
			output.string(path);
			writeDynamicValue(values, row, output, settings, this.#lookup);
		}
		for (let i = sharedData.offsets[row]!; i < sharedData.offsets[row + 1]!; i++) {
			output.string(sharedPaths.get(i));
			output.append(sharedValues.bytesAt(i));
		}
	}

	#isSkipped(path: ByteString): boolean {
		return startsWithSkipped(path, this.type.skipPaths, false) || this.type.matchesSkipPattern(path);
	}

	readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void {
		if (settings.binary.readJsonAsString) {
			this.#insertText(stringPiece(input), output, settings, true);
			return;
		}
		const builder = output as ObjectBuilder;
		const { size } = builder;
		const shared: [ByteString, Uint8Array][] = [];
		const skipValue = (serialization?: BaseSerialization): void => {
			if (serialization) serialization.readBinary(input, serialization.type.createColumn().builder(1), settings);
			else readDynamicValue(input, emptyDynamic(32).builder(1), settings, this.#lookup);
		};
		let isDone = false;
		try {
			for (let left = input.varUInt(); left > 0; left--) {
				const path = input.string();
				if (this.#isSkipped(path)) {
					skipValue();
					continue;
				}
				const typed = this.#typed.get(path);
				const target = typed ? builder.typedPath(path)! : builder.dynamicPath(path);
				if (!target) {
					const start = input.position;
					skipValue();
					shared.push([path, input.bytes.slice(start, input.position)]);
				} else if (target.size > size) {
					if (!settings.json.skipDuplicatedPaths) throw duplicate(path);
					skipValue(typed);
				} else if (typed) typed.readBinary(input, target, settings);
				else readDynamicValue(input, target as VariantBuilder, settings, this.#lookup);
			}
			shared.sort((a, b) => comparePaths(a[0], b[0]));
			for (const [i, [path, value]] of shared.entries()) {
				if (i === 0 || path !== shared[i - 1]![0]) builder.appendShared(path, value);
				else if (!settings.json.skipDuplicatedPaths) throw duplicate(path);
			}
			builder.endRow();
			isDone = true;
		} finally {
			if (!isDone) builder.dropRow();
		}
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const object = column as ColumnObject;
		const write = writers[mode];
		if (!write) {
			this.#writeObject(object, row, output, settings);
			return;
		}
		const text = new ByteWriter();
		this.#writeObject(object, row, text, settings);
		write(output, text.bytes, 0, text.length);
	}

	override writeJsonPretty(column: Column, row: number, output: ByteWriter, settings: FormatSettings, indent: number): void {
		this.#writeObject(column as ColumnObject, row, output, settings, indent);
	}

	/** Writes the paths as nested objects; with an indent each on a line of its own. */
	#writeObject(column: ColumnObject, row: number, output: ByteWriter, settings: FormatSettings, indent = -1): void {
		const { typedPaths, dynamicPaths, sharedData, sharedPaths } = column;
		const entries: [path: ByteString, serialization: BaseSerialization, values: Column, row: number][] = [];
		for (const [path, values] of typedPaths) entries.push([path, this.#typed.get(path)!, values, row]);
		for (const [path, values] of dynamicPaths) if (!values.isNullAt(row)) entries.push([path, this.#dynamic, values, row]);
		for (let i = sharedData.offsets[row]!; i < sharedData.offsets[row + 1]!; i++) {
			entries.push([sharedPaths.get(i), this.#dynamic, column.sharedValueAt(i), 0]);
		}
		entries.sort((a, b) => comparePaths(a[0], b[0]));

		const pretty = indent >= 0;
		const pad = (depth: number): void => {
			if (pretty) output.text(settings.json.prettyIndent.repeat(depth));
		};
		const writeName = (name: ByteString): void => {
			const bytes = stringToBytes(name);
			writeJsonString(output, bytes, 0, bytes.length, settings.json.escapeSlashes);
		};
		output.text(pretty ? "{\n" : "{");
		/** The objects that are open, from the outside in. */
		let open: readonly ByteString[] = [];
		let isFirst = true;
		const startMember = (name: ByteString, depth: number): void => {
			if (!isFirst) output.text(pretty ? ",\n" : ",");
			pad(indent + depth + 1);
			writeName(name);
			output.text(pretty ? " : " : ":");
		};
		for (const [path, serialization, values, valueRow] of entries) {
			const names = path.split(".");
			let common = 0;
			while (common < open.length && common < names.length - 1 && open[common] === names[common]) common++;
			if (common < open.length) {
				if (pretty) output.text("\n");
				for (let depth = open.length; depth > common; depth--) {
					pad(indent + depth);
					output.text(pretty && depth > common + 1 ? "}\n" : "}");
				}
				isFirst = false;
			}
			for (let depth = common; depth < names.length - 1; depth++) {
				startMember(names[depth]!, depth);
				output.text(pretty ? "{\n" : "{");
				isFirst = true;
			}
			open = names.slice(0, -1);
			startMember(names.at(-1)!, open.length);
			isFirst = false;
			if (pretty) serialization.writeJsonPretty(values, valueRow, output, settings, indent + open.length + 1);
			else serialization.writeText("json", values, valueRow, output, settings);
		}
		if (pretty) output.text("\n");
		for (let depth = open.length; depth > 0; depth--) {
			pad(indent + depth);
			output.text(pretty ? "}\n" : "}");
		}
		pad(indent);
		output.text("}");
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const piece = this.#findText(mode, input, settings, strict);
		return piece !== undefined && this.#insertText(piece, output, settings, strict);
	}

	#findText(mode: TextMode, input: ByteReader, settings: FormatSettings, strict: boolean): PieceOfBytes | undefined {
		switch (mode) {
			case "escaped":
				return readEscaped(input);
			case "quoted":
				return readQuoted(input, strict);
			case "csv":
				return readCsvString(input, settings.csv, false, strict);
			case "json":
				return readJsonBrackets(input, 123, strict, true);
			case "raw":
				return readUntilTab(input);
			default:
				return readRest(input);
		}
	}

	#insertText({ bytes, start, end }: PieceOfBytes, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const document = this.#document;
		if (!document.parse(bytes, start, end, !settings.json.strictParser)) {
			if (!strict) return false;
			throw new DbError("INCORRECT_DATA", `Cannot parse JSON object here: ${bytesToString(bytes, start, end)}`);
		}
		this.#insert ??= jsonInserter(this.type, "JSON serialization", this.#lookup);
		const problem = { text: "" };
		if (this.#insert(output, document, 0, defaultInsertOptions, settings, problem)) return true;
		if (!strict) return false;
		throw new DbError("INCORRECT_DATA", `Cannot insert data into JSON column: ${problem.text}`);
	}
}

/** The bytes of a string with its length in front of it. */
function stringPiece(input: ByteReader): PieceOfBytes {
	const length = input.varUInt();
	input.need(length);
	const start = input.position;
	input.position += length;
	return { bytes: input.bytes, start, end: input.position };
}
