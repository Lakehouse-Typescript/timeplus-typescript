import type { Header } from "../common/block.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { decodeDataType } from "../serialization/binary-types.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { type DataType, parseType } from "../types/index.ts";
import { FieldInput, FieldReader, type HeaderOptions } from "./field-input.ts";
import { CellReader, type InputBlock, InputFormat, type InputParams, isEndOfInput } from "./input-format.ts";
import { NativeReader } from "./native.ts";
import type { SchemaReader } from "./schema-reader.ts";

/** Values in binary, one behind the other. */
export class BinaryReader extends FieldReader {
	#count = 0;
	#types: DataType[] = [];
	/** Read values of columns that nobody wants. */
	#skippers: CellReader[] = [];

	override reset(): void {
		this.#types = [];
		this.#skippers = [];
	}

	readNames(): string[] {
		this.#count = this.input.varUInt();
		return Array.from({ length: this.#count }, () => this.input.string());
	}

	readTypes(): string[] {
		const { input } = this;
		const isBinary = this.settings.binary.decodeTypes;
		this.#types = Array.from({ length: this.#count }, () => (isBinary ? decodeDataType(input) : parseType(input.string())));
		this.#skippers = this.#types.map((type) => new CellReader("", type, this.settings));
		return this.#types.map(({ name }) => name);
	}

	readField(cell: CellReader): boolean {
		cell.serialization.readBinary(this.input, cell.builder, this.settings);
		return true;
	}

	skipField(position: number): void {
		const cell = this.#skippers[position];
		if (!cell) {
			throw new DbError(
				"CANNOT_SKIP_UNKNOWN_FIELD",
				"Cannot skip unknown field in RowBinaryWithNames format, because it's type is unknown",
			);
		}
		cell.serialization.readBinary(this.input, cell.builder, this.settings);
		cell.builder.pop(1);
	}
}

export class RowBinaryInput extends FieldInput {
	override readonly isPartial = true;

	constructor(header: Header, settings: FormatSettings, params: InputParams, lines: HeaderOptions) {
		super(header, settings, params, new BinaryReader(settings), { ...lines, isBinary: true });
	}

	protected override explain(): string {
		return "";
	}
}

/** Blocks as Proton sends them, column by column. */
export class NativeInput extends InputFormat {
	override readonly isPartial = true;
	#reader = this.#newReader();

	#newReader(): NativeReader {
		const { header, settings, params, missing } = this;
		return new NativeReader({
			header,
			settings,
			...(params.cast && { cast: params.cast }),
			...(settings.defaultsForOmittedFields && { missing }),
		});
	}

	read(): InputBlock | undefined {
		const { input } = this;
		for (;;) {
			const start = input.position;
			try {
				const block = this.#reader.read(input);
				if (!block || block.columns.length === 0) return undefined;
				if (block.rows === 0) continue;
				const result = this.finishBlock(
					block.columns.map(({ column }) => column),
					block.rows,
				);
				this.#reader = this.#newReader();
				return result;
			} catch (error) {
				if (this.isLastPiece || !isEndOfInput(error)) throw error;
				input.position = start;
				return undefined;
			}
		}
	}
}

/** The columns are those of the first block. */
export class NativeSchemaReader implements SchemaReader {
	readonly rowsRead = 0;
	readonly hasFixedOrder = true;
	readonly isDone = true;
	readonly #settings: FormatSettings;

	constructor(settings: FormatSettings) {
		this.#settings = settings;
	}

	read(input: ByteReader): Header {
		const block = new NativeReader({ settings: this.#settings }).read(input);
		return block?.columns.map(({ name, type }) => ({ name, type })) ?? [];
	}
}
