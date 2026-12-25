import type { Header } from "../../common/block.ts";
import type { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { type InputBlock, InputFormat, type InputParams } from "../input-format.ts";
import type { SchemaReader } from "../schema-reader.ts";
import { unreadable, withStatus } from "./errors.ts";
import { ArrowConverter, headerFromArrow } from "./from-arrow.ts";
import { ArrowFileReader, ArrowStreamReader } from "./ipc-reader.ts";
import type { ArrowSchema } from "./messages.ts";
import type { ArrowBatch } from "./types.ts";

const openingFailed = (status: string): DbError => new DbError("UNKNOWN_EXCEPTION", `Error while opening a table: ${status}`);
const readingFailed = (status: string): DbError => unreadable(`Error while reading batch of Arrow data: ${status}`);

const magic = "ARROW1";

function openFile(input: ByteReader): ArrowFileReader {
	const { bytes, position, end } = input;
	for (let i = 0; i < magic.length; i++) {
		if (position + i >= end || bytes[position + i] !== magic.charCodeAt(i)) throw new DbError("INCORRECT_DATA", "Not a Arrow file");
	}
	input.position = end;
	return withStatus(() => new ArrowFileReader(bytes.subarray(position, end)), openingFailed);
}

/** Files and streams of batches. */
abstract class ArrowInput extends InputFormat {
	#converter: ArrowConverter;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		this.#converter = this.#newConverter();
	}

	#newConverter(): ArrowConverter {
		const { arrow, nullAsDefault } = this.settings;
		return new ArrowConverter(this.header, {
			format: "Arrow",
			allowsMissing: arrow.allowsMissing,
			ignoresCase: arrow.ignoresCase,
			nullIsDefault: nullAsDefault,
			cast: this.params.cast,
		});
	}

	/** Gives the next batch, or undefined if there is none. */
	protected abstract next(): ArrowBatch | undefined;

	read(): InputBlock | undefined {
		for (;;) {
			const batch = withStatus(() => this.next(), readingFailed);
			if (!batch) return undefined;
			if (batch.rows === 0) continue;
			const missing = this.settings.defaultsForOmittedFields ? this.missing : undefined;
			const columns = withStatus(() => this.#converter.convert(batch, missing), readingFailed);
			return this.finishBlock(columns, batch.rows);
		}
	}
}

export class ArrowFileInput extends ArrowInput {
	#file: ArrowFileReader | undefined;
	#batch = 0;

	protected next(): ArrowBatch | undefined {
		this.#file ??= openFile(this.input);
		return this.#batch < this.#file.batchCount ? this.#file.read(this.#batch++) : undefined;
	}

	override reset(): void {
		super.reset();
		this.#file = undefined;
		this.#batch = 0;
	}
}

export class ArrowStreamInput extends ArrowInput {
	override readonly isPartial = true;
	#stream = new ArrowStreamReader();

	protected next(): ArrowBatch | undefined {
		const { input, isLastPiece } = this;
		if (!withStatus(() => this.#stream.open(input, isLastPiece), openingFailed)) return undefined;
		const batch = this.#stream.read(input, isLastPiece);
		// Nobody looks at what stands behind the end.
		if (this.#stream.isAtEnd) input.position = input.end;
		return batch;
	}

	override reset(): void {
		super.reset();
		this.#stream = new ArrowStreamReader();
	}
}

/** Reads the columns out of the footer of a file or the first message of a stream. */
export class ArrowSchemaReader implements SchemaReader {
	readonly rowsRead = 0;
	readonly isDone = true;
	readonly hasFixedOrder = false;
	readonly #settings: FormatSettings;
	readonly #isStream: boolean;

	constructor(settings: FormatSettings, isStream: boolean) {
		this.#settings = settings;
		this.#isStream = isStream;
	}

	read(input: ByteReader): Header {
		const schema: ArrowSchema = this.#isStream
			? withStatus(() => new ArrowStreamReader().open(input)!, openingFailed)
			: openFile(input).schema;
		return headerFromArrow(schema.fields, this.#isStream ? "ArrowStream" : "Arrow", this.#settings.arrow.skipsUnsupported, this.#settings);
	}
}
