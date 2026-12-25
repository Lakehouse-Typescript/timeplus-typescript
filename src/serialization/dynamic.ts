import {
	type Column,
	type ColumnBuilder,
	type ColumnStatistics,
	ColumnString,
	ColumnVariant,
	NULL_DISCRIMINATOR,
	type SharedValueCodec,
	StringBuilder,
	type VariantBuilder,
} from "../columns/index.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import { type DataType, type DynamicType, parseType, types, VariantType, withCustomName } from "../types/index.ts";
import { BaseSerialization } from "./base.ts";
import { decodeDataType, encodeDataType } from "./binary-types.ts";
import { type EscapingRule, type FormatSettings, formatSettingsFrom } from "./format-settings.ts";
import { finishJsonType, inferField, isCompleteType, JsonInference } from "./infer-type.ts";
import { nullText } from "./nullable.ts";
import type { BulkReadOptions, BulkWriteOptions, Substream, SubstreamPath, TextMode } from "./serialization.ts";
import { readFieldText, type VariantCounts, VariantSerialization } from "./variant.ts";

export type SerializationLookup = (type: DataType) => BaseSerialization;

const structureStream: Substream = { kind: "dynamic_structure" };
const dataStream: Substream = { kind: "dynamic_data" };

/** Versions of the structure. The first one has the number of types twice. */
const version1 = 1n;
const version2 = 2n;

/** In streams the values beyond the largest number of types are strings of the type and the value, as one more type of the variant. */
const sharedName = "shared_variant";
const sharedType = withCustomName(types.string, sharedName);

/** How many types of shared data the statistics can have. */
const sharedStatisticsLimit = 256;

const typesByName = new Map<string, DataType>();

/** The type with a name that comes from a column. */
export function typeNamed(name: string): DataType {
	let type = typesByName.get(name);
	if (!type) {
		type = parseType(name);
		typesByName.set(name, type);
	}
	return type;
}

let defaultSettings: FormatSettings | undefined;

/** The settings for values in shared data, which do not depend on those of the query. */
export function sharedDataSettings(): FormatSettings {
	defaultSettings ??= formatSettingsFrom(new Settings());
	return defaultSettings;
}

/** Writes and reads the values in the shared data of json columns. */
export function sharedValueCodec(lookup: SerializationLookup): SharedValueCodec {
	const text = new ByteWriter(256);
	return {
		write(column: ColumnVariant, row: number, output: StringBuilder): void {
			text.clear();
			writeDynamicValue(column, row, text, sharedDataSettings(), lookup);
			output.appendBytes(text.bytes, 0, text.length);
		},
		read(bytes: Uint8Array, output: VariantBuilder): void {
			readDynamicValue(new ByteReader(bytes), output, sharedDataSettings(), lookup);
		},
	};
}

/** Writes the type and then the value; the type of null is `nothing`. */
export function writeDynamicValue(
	{ types: names, variants, discriminators, offsets }: ColumnVariant,
	row: number,
	output: ByteWriter,
	settings: FormatSettings,
	lookup: SerializationLookup,
): void {
	const discriminator = discriminators[row]!;
	if (discriminator === NULL_DISCRIMINATOR) {
		output.u8(0);
		return;
	}
	const type = typeNamed(names[discriminator]!);
	encodeDataType(type, output);
	lookup(type).writeBinary(variants[discriminator]!, offsets[row]!, output, settings);
}

/** Reads what {@link writeDynamicValue} wrote. */
export function readDynamicValue(
	input: ByteReader,
	output: VariantBuilder,
	settings: FormatSettings,
	lookup: SerializationLookup,
	isShared = false,
): void {
	const type = decodeDataType(input);
	if (type.id === "nothing") {
		output.appendDefault();
		return;
	}
	const index = output.indexOf(type.name, isShared);
	lookup(typeNamed(type.name)).readBinary(input, output.variant(index), settings);
	output.commit(index);
}

/** The names of the types that are written, with the shared data as one of them. */
function streamNames({ types: names, shared }: ColumnVariant): string[] {
	return [...names.filter((_, i) => !shared.has(i)), sharedName].sort((a, b) => (a < b ? -1 : 1));
}

/** A dynamic column as it is in streams: a variant of the types with these names. */
function toStreams(column: ColumnVariant, names: readonly string[], lookup: SerializationLookup): ColumnVariant {
	const { types: known, variants, shared, discriminators, offsets, size } = column;
	const places = new Uint8Array(256).fill(NULL_DISCRIMINATOR);
	const parts = names.map((name): Column => (name === sharedName ? ColumnString.of([]) : typeNamed(name).createColumn()));
	known.forEach((name, i) => {
		if (shared.has(i)) return;
		const place = names.indexOf(name);
		if (place < 0) {
			throw new DbError(
				"LOGICAL_ERROR",
				`Mismatch of internal columns of Dynamic. Expected: ${names.join(", ")}, Got: ${known.join(", ")}`,
			);
		}
		places[i] = place;
		parts[place] = variants[i]!;
	});
	const sharedPlace = names.indexOf(sharedName);
	const numbers = new Uint8Array(size);
	let rows = offsets;
	if (shared.size === 0) for (let row = 0; row < size; row++) numbers[row] = places[discriminators[row]!]!;
	else {
		const strings = new StringBuilder();
		const codec = sharedValueCodec(lookup);
		rows = offsets.slice();
		for (let row = 0; row < size; row++) {
			const discriminator = discriminators[row]!;
			numbers[row] = places[discriminator]!;
			if (!shared.has(discriminator)) continue;
			numbers[row] = sharedPlace;
			rows[row] = strings.size;
			codec.write(column, row, strings);
		}
		parts[sharedPlace] = strings.finish();
	}
	return new ColumnVariant(names, parts, numbers, rows);
}

/** Turns what {@link toStreams} gives into a dynamic column again. */
function fromStreams(
	{ types: names, variants, discriminators, offsets }: ColumnVariant,
	statistics: ColumnStatistics | undefined,
	lookup: SerializationLookup,
): ColumnVariant {
	const place = names.indexOf(sharedName);
	const maxTypes = names.length - 1;
	const numbers = new Uint8Array(discriminators.length);
	let hasShared = false;
	for (let row = 0; row < numbers.length; row++) {
		const discriminator = discriminators[row]!;
		if (discriminator === place) hasShared = true;
		numbers[row] = discriminator !== NULL_DISCRIMINATOR && discriminator > place ? discriminator - 1 : discriminator;
	}
	const own = names.filter((_, i) => i !== place);
	const columns = variants.filter((_, i) => i !== place);
	if (!hasShared) return new ColumnVariant(own, columns, numbers, offsets, "dynamic", { maxTypes, statistics });

	// The strings become columns of their types.
	const strings = variants[place] as ColumnString;
	const builder = new ColumnVariant([], [], new Uint8Array(0), new Uint32Array(0), "dynamic", { maxTypes: 0 }).builder(strings.size);
	const input = new ByteReader(strings.chars);
	for (let i = 0; i < strings.size; i++) {
		input.position = strings.offsets[i]!;
		readDynamicValue(input, builder, sharedDataSettings(), lookup, true);
	}
	const values = builder.finish();
	const rows = offsets.slice();
	for (let row = 0; row < rows.length; row++) {
		if (discriminators[row] !== place) continue;
		const at = offsets[row]!;
		const discriminator = values.discriminators[at]!;
		numbers[row] = discriminator === NULL_DISCRIMINATOR ? discriminator : own.length + discriminator;
		rows[row] = values.offsets[at]!;
	}
	const shared = new Set(values.types.map((_, i) => own.length + i));
	return new ColumnVariant([...own, ...values.types], [...columns, ...values.variants], numbers, rows, "dynamic", {
		maxTypes,
		shared,
		statistics,
	});
}

interface WriteState {
	readonly names: readonly string[];
	readonly variant: VariantSerialization;
	readonly state: unknown;
	/** The last column that was written and what it is in streams. */
	last: ColumnVariant;
	inStreams: ColumnVariant;
	readonly counts: VariantCounts | undefined;
	readonly shared: Map<string, number>;
}

interface ReadState {
	readonly variant: VariantSerialization;
	readonly statistics: ColumnStatistics | undefined;
	readonly state: unknown;
}

function writeStatistics(output: ByteWriter, counts: readonly number[], shared: ReadonlyMap<string, number>): void {
	for (const count of counts) output.varUInt(count);
	output.varUInt(shared.size);
	for (const [name, count] of shared) {
		output.string(name);
		output.varUInt(count);
	}
}

/** Counts the types in the shared data of some rows. */
function countShared(
	{ types: names, shared, discriminators }: ColumnVariant,
	start: number,
	end: number,
	counts: Map<string, number>,
): void {
	if (shared.size === 0) return;
	for (let row = start; row < end; row++) {
		const discriminator = discriminators[row]!;
		if (!shared.has(discriminator)) continue;
		const name = names[discriminator]!;
		const known = counts.get(name);
		if (known !== undefined) counts.set(name, known + 1);
		else if (counts.size < sharedStatisticsLimit) counts.set(name, 1);
	}
}

const rules: Partial<Record<TextMode, EscapingRule>> = { json: "JSON", quoted: "Quoted", csv: "CSV", escaped: "Escaped" };

/** Values of any type, each with its own. */
export class DynamicSerialization extends BaseSerialization {
	declare readonly type: DynamicType;
	readonly #lookup: SerializationLookup;

	constructor(type: DynamicType, lookup: SerializationLookup) {
		super(type);
		this.#lookup = lookup;
	}

	#variantOf(names: readonly string[]): VariantSerialization {
		return new VariantSerialization(
			new VariantType(names.map((name) => (name === sharedName ? sharedType : typeNamed(name)))),
			names.map((name) => this.#lookup(name === sharedName ? sharedType : typeNamed(name))),
		);
	}

	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void {
		visit([...path, structureStream]);
		if (!column) return;
		const names = streamNames(column as ColumnVariant);
		this.#variantOf(names).streams([...path, dataStream], visit, toStreams(column as ColumnVariant, names, this.#lookup));
	}

	override writePrefix(source: Column, path: SubstreamPath, options: BulkWriteOptions): unknown {
		const column = source as ColumnVariant;
		const output = options.stream([...path, structureStream]);
		if (!output)
			throw new DbError("LOGICAL_ERROR", "Missing stream for Dynamic column structure during serialization of binary bulk state prefix");
		const names = streamNames(column);
		const inStreams = toStreams(column, names, this.#lookup);
		const own = names.filter((name) => name !== sharedName);
		output.u64(options.objectVersion1 ? version1 : version2);
		if (options.objectVersion1) output.varUInt(own.length);
		output.varUInt(own.length);
		for (const name of own) {
			if (options.native && options.format.native.encodeTypes) encodeDataType(typeNamed(name), output);
			else output.string(name);
		}
		if (options.statistics === "prefix") {
			const { statistics } = column;
			if (statistics?.source === "merge") {
				writeStatistics(
					output,
					names.map((name) => statistics.values.get(name) ?? 0),
					statistics.shared,
				);
			} else {
				const counts = names.map(() => 0);
				for (const discriminator of inStreams.discriminators) if (discriminator !== NULL_DISCRIMINATOR) counts[discriminator]!++;
				const shared = new Map<string, number>();
				countShared(column, 0, column.size, shared);
				writeStatistics(output, counts, shared);
			}
		}
		const variant = this.#variantOf(names);
		return {
			names,
			variant,
			state: variant.writePrefix(inStreams, [...path, dataStream], options),
			last: column,
			inStreams,
			counts: options.statistics === "prefix" ? undefined : names.map(() => 0),
			shared: new Map(),
		} satisfies WriteState;
	}

	writeBulk(source: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const column = source as ColumnVariant;
		const written = state as WriteState;
		if (written.last !== column) {
			written.inStreams = toStreams(column, written.names, this.#lookup);
			written.last = column;
		}
		written.variant.writeBulk(written.inStreams, start, end, [...path, dataStream], options, written.state, written.counts);
		if (written.counts) countShared(column, start, end, written.shared);
	}

	override writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const { variant, state: inner, counts, shared } = state as WriteState;
		const output = options.stream([...path, structureStream]);
		if (output && options.statistics === "suffix") writeStatistics(output, counts!, shared);
		variant.writeSuffix([...path, dataStream], options, inner);
	}

	override readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown {
		const input = options.stream([...path, structureStream]);
		if (!input) return undefined;
		const version = input.u64();
		if (version !== version1 && version !== version2) {
			throw new DbError("INCORRECT_DATA", `Invalid version for Dynamic structure serialization: ${version}`);
		}
		if (version === version1) input.varUInt();
		const count = input.varUInt();
		const names: string[] = [];
		for (let i = 0; i < count; i++) {
			names.push(options.native && options.format.native.decodeTypes ? decodeDataType(input).name : typeNamed(input.string()).name);
		}
		names.push(sharedName);
		names.sort((a, b) => (a < b ? -1 : 1));
		let statistics: ColumnStatistics | undefined;
		if (options.readStatistics) {
			const values = new Map(names.map((name) => [name, input.varUInt()]));
			const shared = new Map(Array.from({ length: input.varUInt() }, () => [input.string(), input.varUInt()]));
			statistics = { source: "read", values, shared };
		}
		const variant = this.#variantOf(names);
		return { variant, statistics, state: variant.readPrefix([...path, dataStream], options) } satisfies ReadState;
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column {
		if (!state) return this.type.createColumn();
		const { variant, statistics, state: inner } = state as ReadState;
		return fromStreams(variant.readBulk(rows, [...path, dataStream], options, inner), statistics, this.#lookup);
	}

	writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		writeDynamicValue(column as ColumnVariant, row, output, settings, this.#lookup);
	}

	readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void {
		readDynamicValue(input, output as VariantBuilder, settings, this.#lookup);
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { types: names, discriminators, variants, offsets } = column as ColumnVariant;
		const discriminator = discriminators[row]!;
		if (discriminator === NULL_DISCRIMINATOR) output.text(nullText(mode, settings));
		else this.#lookup(typeNamed(names[discriminator]!)).writeText(mode, variants[discriminator]!, offsets[row]!, output, settings);
	}

	override writeJsonPretty(column: Column, row: number, output: ByteWriter, settings: FormatSettings, indent: number): void {
		const { types: names, discriminators, variants, offsets } = column as ColumnVariant;
		const discriminator = discriminators[row]!;
		if (discriminator === NULL_DISCRIMINATOR) output.text("null");
		else {
			const nested = this.#lookup(typeNamed(names[discriminator]!));
			nested.writeJsonPretty(variants[discriminator]!, offsets[row]!, output, settings, indent);
		}
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const piece = readFieldText(mode, input, settings, strict);
		if (!piece) return false;
		let field = piece.bytes.slice(piece.start, piece.end);
		const builder = output as VariantBuilder;
		const rule = rules[mode] ?? "Raw";
		const info = rule === "JSON" ? new JsonInference() : undefined;
		let type = inferField(field, settings, rule, info);
		if (type && info) type = finishJsonType(type, settings, info);
		if (!type || !isCompleteType(type)) {
			// A type that is there already may do, and else it is a string.
			for (const [name, index] of builder.ownTypes()) {
				const variant = builder.variant(index);
				const { size } = variant;
				if (this.#lookup(typeNamed(name)).tryReadText(mode, new ByteReader(field), variant, settings)) {
					builder.commit(index);
					return true;
				}
				if (variant.size > size) variant.pop(variant.size - size);
			}
			type = types.string;
			if (rule === "Quoted" && (field.length < 2 || field[0] !== 39 || field.at(-1) !== 39)) {
				const quoted = new Uint8Array(field.length + 2).fill(39);
				quoted.set(field, 1);
				field = quoted;
			}
		}
		const index = builder.indexOf(type.name);
		this.#lookup(typeNamed(type.name)).readText(mode, new ByteReader(field), builder.variant(index), settings);
		builder.commit(index);
		return true;
	}
}
