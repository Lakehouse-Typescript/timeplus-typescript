import { type Column, type ColumnBuilder, ColumnVariant, NULL_DISCRIMINATOR, type VariantBuilder } from "../columns/index.ts";
import { bytesToString } from "../common/bstr.ts";
import { ByteReader, type ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { type DataType, isArray, isLowCardinality, isMap, isNullable, isTuple, isVariant, type VariantType } from "../types/index.ts";
import { BaseSerialization } from "./base.ts";
import type { FormatSettings } from "./format-settings.ts";
import { nullText, takeNull } from "./nullable.ts";
import { readJsonField, readQuotedField } from "./read-field.ts";
import { type Piece, readCsvString, readEscaped, readRest, readUntilTab } from "./read-text.ts";
import type { BulkReadOptions, BulkWriteOptions, Serialization, Substream, SubstreamPath, TextMode } from "./serialization.ts";

const discriminatorsStream: Substream = { kind: "variant_discriminators" };
const elementsStream: Substream = { kind: "variant_elements" };

/** How the numbers of the types are written: one byte for each row, or one for a whole granule if they are all the same. */
const basicMode = 0n;
const compactMode = 1n;
const plainGranule = 0;
const compactGranule = 1;

/** Types in the order in which text is tried against them when nothing else decides. */
const textPriority = new Map(
	(
		"array tuple map aggregate_function enum8 enum16 uuid ipv4 ipv6 int8 uint8 int16 uint16 int32 uint32 int64 uint64 int128 uint128 " +
		"int256 uint256 decimal32 decimal64 decimal128 decimal256 float32 float64 date date32 datetime datetime64 fixed_string string"
	)
		.split(" ")
		.map((id, i, all) => [id, all.length - i]),
);

/** Depth of nesting, priority, and depth of `nullable` and `low_cardinality`. The larger of two is tried first. */
type Priority = readonly [depth: number, priority: number, simpleDepth: number];

function deepest(parts: readonly Priority[], priority: number): Priority {
	return [Math.max(0, ...parts.map((part) => part[0])), priority, Math.max(0, ...parts.map((part) => part[2]))];
}

function priorityOf(type: DataType, depth = 0, simpleDepth = 0): Priority {
	if (isNullable(type) || isLowCardinality(type)) return priorityOf(type.nested, depth, simpleDepth + 1);
	const own = textPriority.get(type.id) ?? 0;
	if (type.id === "bool") return [depth, textPriority.get("int8")! + 1, simpleDepth];
	if (isVariant(type)) {
		const parts = type.variants.map((variant) => priorityOf(variant, depth, simpleDepth));
		return deepest(parts, Math.max(0, ...parts.map((part) => part[1])));
	}
	const inner = isArray(type) ? [type.nested] : isTuple(type) ? type.elements : isMap(type) ? [type.key, type.value] : undefined;
	if (!inner) return [depth, own, simpleDepth];
	const parts = inner.map((element) => priorityOf(element, depth + 1, simpleDepth));
	return deepest(
		parts,
		parts.reduce((sum, part) => sum + part[1], own),
	);
}

const comparePriorities = (a: Priority, b: Priority): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** The order in which types are tried on text whose type is not known. */
export function textOrder(types: readonly DataType[]): number[] {
	const priorities = types.map((type) => priorityOf(type));
	return [...priorities.keys()].sort((a, b) => comparePriorities(priorities[b]!, priorities[a]!));
}

const modeNames: Record<TextMode, string> = {
	escaped: "escaped",
	raw: "raw",
	quoted: "quoted",
	csv: "CSV",
	plain: "text",
	json: "JSON",
	xml: "XML",
};

/** Reads the text of one value whose type is not known yet. */
export function readFieldText(mode: TextMode, input: ByteReader, settings: FormatSettings, strict: boolean): Piece | undefined {
	switch (mode) {
		case "json":
			return readJsonField(input, settings.json, strict);
		case "quoted":
			return readQuotedField(input, strict);
		case "csv":
			return readCsvString(input, settings.csv, true, strict);
		case "escaped":
			return readEscaped(input);
		case "raw":
			return readUntilTab(input);
		default:
			return readRest(input);
	}
}

interface WriteState {
	readonly states: readonly unknown[];
}

interface ReadState {
	readonly compact: boolean;
	readonly states: readonly unknown[];
	/** Rows of the current granule that are still to come, and the number of their type if it is the same for all. */
	remaining: number;
	single: number | undefined;
}

/** Counts the values of each type that were written, for the statistics of dynamic columns. */
export type VariantCounts = number[];

export class VariantSerialization extends BaseSerialization {
	declare readonly type: VariantType;
	readonly #nested: readonly Serialization[];
	readonly #paths: readonly Substream[];
	readonly #textOrder: readonly number[];

	constructor(type: VariantType, nested: readonly Serialization[]) {
		super(type);
		this.#nested = nested;
		this.#paths = type.variants.map(({ name }) => ({ kind: "variant_element", name }));
		this.#textOrder = textOrder(type.variants);
	}

	#path(path: SubstreamPath, variant: number): SubstreamPath {
		return [...path, elementsStream, this.#paths[variant]!];
	}

	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void {
		visit([...path, discriminatorsStream]);
		const variants = (column as ColumnVariant | undefined)?.variants;
		this.#nested.forEach((nested, i) => {
			nested.streams(this.#path(path, i), visit, variants?.[i]);
		});
	}

	override writePrefix(column: Column, path: SubstreamPath, options: BulkWriteOptions): unknown {
		options.stream([...path, discriminatorsStream])?.u64(options.compactDiscriminators ? compactMode : basicMode);
		const { variants } = column as ColumnVariant;
		return { states: this.#nested.map((nested, i) => nested.writePrefix(variants[i]!, this.#path(path, i), options)) } satisfies WriteState;
	}

	override writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const { states } = state as WriteState;
		this.#nested.forEach((nested, i) => {
			nested.writeSuffix(this.#path(path, i), options, states[i]);
		});
	}

	writeBulk(
		column: Column,
		start: number,
		end: number,
		path: SubstreamPath,
		options: BulkWriteOptions,
		state: unknown,
		counts?: VariantCounts,
	): void {
		const rows = end - start;
		if (rows <= 0) return;
		const { variants, discriminators, offsets, size } = column as ColumnVariant;
		const { states } = state as WriteState;
		const first = discriminators[start]!;
		const isWhole = rows === size;

		const perVariant = new Uint32Array(this.#nested.length);
		for (let row = start; row < end; row++) if (discriminators[row] !== NULL_DISCRIMINATOR) perVariant[discriminators[row]!]!++;
		const isUniform = first === NULL_DISCRIMINATOR ? perVariant.every((count) => count === 0) : perVariant[first] === rows;

		const output = options.stream([...path, discriminatorsStream]);
		if (output) {
			const slice = discriminators.subarray(start, end);
			if (options.compactDiscriminators) {
				output.varUInt(rows);
				// Proton sees that all values of a granule have one type only if that holds for the column, or for null.
				const isCompact = isUniform && (first === NULL_DISCRIMINATOR || rows === 1 || discriminators.every((other) => other === first));
				output.u8(isCompact ? compactGranule : plainGranule);
				if (isCompact) output.u8(first);
				else output.raw(slice);
			} else output.raw(slice);
		}

		for (let i = 0; i < this.#nested.length; i++) {
			const count = perVariant[i]!;
			if (counts) counts[i]! += count;
			const inner = this.#path(path, i);
			if (count === 0) {
				if (isWhole && !isUniform) this.#nested[i]!.writeBulk(variants[i]!, 0, 0, inner, options, states[i]);
				continue;
			}
			const taken = new Uint32Array(count);
			let n = 0;
			let isRange = true;
			for (let row = start; row < end; row++) {
				if (discriminators[row] !== i) continue;
				const offset = offsets[row]!;
				if (n > 0 && offset !== taken[n - 1]! + 1) isRange = false;
				taken[n++] = offset;
			}
			if (isRange) this.#nested[i]!.writeBulk(variants[i]!, taken[0]!, taken[0]! + count, inner, options, states[i]);
			else this.#nested[i]!.writeBulk(variants[i]!.gather(taken), 0, count, inner, options, states[i]);
		}
	}

	override readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown {
		const input = options.stream([...path, discriminatorsStream]);
		if (!input) return undefined;
		const mode = input.u64();
		if (mode > compactMode) throw new DbError("INCORRECT_DATA", "Invalid version for SerializationVariant discriminators column.");
		const states = this.#nested.map((nested, i) => nested.readPrefix(this.#path(path, i), options));
		return { compact: mode === compactMode, states, remaining: 0, single: undefined } satisfies ReadState;
	}

	#readDiscriminators(rows: number, input: ByteReader, state: ReadState, options: BulkReadOptions): Uint8Array {
		if (!state.compact) return input.take(Math.min(rows, input.remaining)).slice();
		if (options.continuous === false) state.remaining = 0;
		const result = new Uint8Array(rows);
		let size = 0;
		while (size < rows) {
			if (state.remaining === 0) {
				if (input.atEnd) break;
				state.remaining = input.varUInt();
				state.single = input.u8() === compactGranule ? input.u8() : undefined;
			}
			const count = Math.min(rows - size, state.remaining);
			if (state.single === undefined) result.set(input.take(count), size);
			else result.fill(state.single, size, size + count);
			state.remaining -= count;
			size += count;
		}
		return result.subarray(0, size);
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): ColumnVariant {
		const input = options.stream([...path, discriminatorsStream]);
		if (!input || !state) return this.type.createColumn() as ColumnVariant;
		const discriminators = this.#readDiscriminators(rows, input, state as ReadState, options);
		const counts = new Uint32Array(this.#nested.length);
		const offsets = new Uint32Array(discriminators.length);
		for (let row = 0; row < offsets.length; row++) {
			const discriminator = discriminators[row]!;
			if (discriminator !== NULL_DISCRIMINATOR) offsets[row] = counts[discriminator]!++;
		}
		const variants = this.#nested.map((nested, i) =>
			nested.readBulk(counts[i]!, this.#path(path, i), options, (state as ReadState).states[i]),
		);
		return new ColumnVariant(
			this.type.variants.map(({ name }) => name),
			variants,
			discriminators,
			offsets,
		);
	}

	writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { discriminators, variants, offsets } = column as ColumnVariant;
		const discriminator = discriminators[row]!;
		output.u8(discriminator);
		if (discriminator !== NULL_DISCRIMINATOR) {
			this.#nested[discriminator]!.writeBinary(variants[discriminator]!, offsets[row]!, output, settings);
		}
	}

	readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void {
		const builder = output as VariantBuilder;
		const discriminator = input.u8();
		if (discriminator === NULL_DISCRIMINATOR) {
			builder.appendDefault();
			return;
		}
		const nested = this.#nested[discriminator];
		if (!nested) throw new DbError("INCORRECT_DATA", `Unknown discriminator ${discriminator} of type ${this.type.name}`);
		nested.readBinary(input, builder.variant(discriminator), settings);
		builder.commit(discriminator);
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { discriminators, variants, offsets } = column as ColumnVariant;
		const discriminator = discriminators[row]!;
		if (discriminator === NULL_DISCRIMINATOR) output.text(nullText(mode, settings));
		else this.#nested[discriminator]!.writeText(mode, variants[discriminator]!, offsets[row]!, output, settings);
	}

	override writeJsonPretty(column: Column, row: number, output: ByteWriter, settings: FormatSettings, indent: number): void {
		const { discriminators, variants, offsets } = column as ColumnVariant;
		const discriminator = discriminators[row]!;
		if (discriminator === NULL_DISCRIMINATOR) output.text("null");
		else this.#nested[discriminator]!.writeJsonPretty(variants[discriminator]!, offsets[row]!, output, settings, indent);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const piece = readFieldText(mode, input, settings, strict);
		if (!piece) return false;
		// The bytes of the piece may be used again by what comes now.
		const bytes = piece.bytes.slice(piece.start, piece.end);
		if (this.#parseField(mode, bytes, output as VariantBuilder, settings)) return true;
		if (!strict) return false;
		throw new DbError("INCORRECT_DATA", `Cannot parse ${modeNames[mode]} value of type ${this.type.name} here: ${bytesToString(bytes)}`);
	}

	/** Finds the first type that can read all of the text. */
	#parseField(mode: TextMode, bytes: Uint8Array, builder: VariantBuilder, settings: FormatSettings): boolean {
		const input = new ByteReader(bytes);
		if (takeNull(mode, input, settings) && input.atEnd) {
			builder.appendDefault();
			return true;
		}
		for (const index of this.#textOrder) {
			const variant = builder.variant(index);
			const { size } = variant;
			input.position = 0;
			if (this.#nested[index]!.tryReadText(mode, input, variant, settings) && input.atEnd) {
				builder.commit(index);
				return true;
			}
			if (variant.size > size) variant.pop(variant.size - size);
		}
		return false;
	}
}
