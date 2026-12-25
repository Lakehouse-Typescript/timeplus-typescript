import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { FormatSettings, Serialization } from "../../serialization/index.ts";
import { RowOutputFormat } from "../output-format.ts";
import { ProtobufEncoder } from "./encoder.ts";
import { describePlan, planFor } from "./plan.ts";
import { messageFor } from "./schemas.ts";
import { type ValueWriter, WriterMaker } from "./write-values.ts";

abstract class ProtobufOutput extends RowOutputFormat {
	override readonly output = new ProtobufEncoder(4096);
	override readonly contentType = "application/octet-stream";
	/** Gets the messages. */
	protected readonly encoder: ProtobufEncoder;
	readonly #fields: ValueWriter;
	#columns: readonly Column[] | undefined;

	constructor(header: Header, settings: FormatSettings, isList: boolean) {
		super(header, settings);
		this.encoder = isList ? new ProtobufEncoder(4096) : this.output;
		const message = messageFor(header, settings, isList);
		const names = header.map(({ name }) => name);
		const plan = planFor(names, this.types, message, { isForWriting: true, opensWrappers: settings.protobuf.writesWrappers });
		const describe = (): string => (isList ? `ProtobufSerializerEnvelope ->\n${describePlan(plan, 1)}` : describePlan(plan));
		this.#fields = new WriterMaker(this.encoder, settings, describe).fields(plan);
	}

	protected writeFields(columns: readonly Column[], row: number): void {
		if (columns !== this.#columns) {
			this.#fields.start(columns);
			this.#columns = columns;
		}
		this.#fields.write(row);
	}

	protected override writeField(_serialization: Serialization, _column: Column, _row: number): void {}
}

/** Messages behind one another with their lengths before them, or a single one without. */
class ProtobufRowOutput extends ProtobufOutput {
	override readonly processor = "ProtobufRowOutputFormat";
	readonly #hasLengths: boolean;
	/** Only one row may be written, even if the format starts anew. */
	readonly #isAlone: boolean;
	#hasWritten = false;

	constructor(header: Header, settings: FormatSettings, hasLengths: boolean) {
		super(header, settings, false);
		this.#hasLengths = hasLengths;
		this.#isAlone = !hasLengths && !settings.protobuf.allowsManyRows;
	}

	protected override writeRow(columns: readonly Column[], row: number): void {
		const { encoder } = this;
		if (this.#hasLengths) {
			const start = encoder.startSized();
			this.writeFields(columns, row);
			encoder.endSized(start);
			return;
		}
		if (this.#isAlone && this.#hasWritten) {
			throw new DbError(
				"NO_ROW_DELIMITER",
				"The ProtobufSingle format can't be used to write multiple rows because this format doesn't have any row delimiter.",
			);
		}
		this.#hasWritten = true;
		this.writeFields(columns, row);
	}
}

/** All messages stand in one that is around them, whose length is before it. */
class ProtobufListOutput extends ProtobufOutput {
	override readonly processor = "ProtobufListOutputFormat";

	constructor(header: Header, settings: FormatSettings) {
		super(header, settings, true);
	}

	protected override writeRow(columns: readonly Column[], row: number): void {
		const { encoder } = this;
		const start = encoder.startNested(1, false);
		this.writeFields(columns, row);
		encoder.endSized(start);
	}

	protected override writeEnd(): void {
		const { encoder, output } = this;
		output.varint(encoder.length);
		output.append(encoder.view());
		encoder.clear();
	}

	override reset(): void {
		super.reset();
		this.encoder.clear();
	}
}

export const createProtobufOutput = (header: Header, settings: FormatSettings): RowOutputFormat =>
	new ProtobufRowOutput(header, settings, true);
export const createProtobufSingleOutput = (header: Header, settings: FormatSettings): RowOutputFormat =>
	new ProtobufRowOutput(header, settings, false);
export const createProtobufListOutput = (header: Header, settings: FormatSettings): RowOutputFormat =>
	new ProtobufListOutput(header, settings);
