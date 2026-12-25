import type { AggregateFunction, AggregateFunctionType } from "../aggregates/aggregate-function.ts";
import { type AggregateStateValue, type Column, ColumnAggregateState, type ColumnBuilder } from "../columns/index.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { PlainSerialization } from "./base.ts";
import type { FormatSettings } from "./format-settings.ts";
import type { TextMode } from "./serialization.ts";
import { readStringText, writeStringText } from "./simple.ts";

/** States of aggregate functions. Their text is that of a string with the bytes of the state. */
export class AggregateStateSerialization extends PlainSerialization {
	readonly #function: AggregateFunction;

	constructor(type: AggregateFunctionType) {
		super(type);
		this.#function = type.function;
	}

	#read(input: ByteReader): AggregateStateValue {
		return { aggregateState: true, state: this.#function.deserialize(input) };
	}

	protected writeRows(column: Column, start: number, end: number, output: ByteWriter): void {
		for (let row = start; row < end; row++) this.writeBinary(column, row, output);
	}

	protected readRows(rows: number, input: ByteReader): Column {
		const states: AggregateStateValue[] = [];
		while (states.length < rows && !input.atEnd) states.push(this.#read(input));
		return new ColumnAggregateState(states, (this.type.createColumn() as ColumnAggregateState).create);
	}

	writeBinary(column: Column, row: number, output: ByteWriter): void {
		this.#function.serialize((column as ColumnAggregateState).states[row]!.state, output);
	}

	readBinary(input: ByteReader, output: ColumnBuilder): void {
		output.append(this.#read(input));
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const state = new ByteWriter();
		this.writeBinary(column, row, state);
		writeStringText(mode === "markdown" ? "escaped" : mode, output, settings, state.view());
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const piece = readStringText(mode, input, settings, strict);
		if (!piece) return false;
		output.append(this.#read(new ByteReader(piece.bytes.slice(piece.start, piece.end))));
		return true;
	}
}
