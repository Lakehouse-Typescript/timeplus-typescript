import type { Header } from "../../common/block.ts";
import type { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { ArrowError, libraryError, withStatus } from "../arrow/errors.ts";
import { ArrowConverter, headerFromArrow, lower, splitName } from "../arrow/from-arrow.ts";
import type { ArrowField } from "../arrow/types.ts";
import { type InputBlock, InputFormat, type InputParams } from "../input-format.ts";
import type { SchemaReader } from "../schema-reader.ts";
import { columnsOf, type OrcFile, openOrc } from "./file.ts";
import { StripeReader } from "./stripe-reader.ts";

const openingFailed = (status: string): DbError => new DbError("BAD_ARGUMENTS", status);

/** Reads something of a stripe. Nobody turns the errors of the library into other ones there. */
function fromStripe<T>(read: () => T): T {
	try {
		return read();
	} catch (error) {
		if (!(error instanceof ArrowError)) throw error;
		const { status, message } = error;
		if (status.startsWith("IOError")) throw libraryError("orc::ParseError", message);
		if (status.startsWith("Unknown error")) throw libraryError("std::logic_error", message);
		throw new DbError("CANNOT_READ_ALL_DATA", `Failed to create batch reader: ${status}`);
	}
}

const magic = "ORC";

interface OpenFile {
	readonly file: OrcFile;
	readonly fields: readonly ArrowField[];
}

function openFile(input: ByteReader): OpenFile {
	const { bytes, position, end } = input;
	for (let i = 0; i < magic.length; i++) {
		if (position + i >= end || bytes[position + i] !== magic.charCodeAt(i)) throw new DbError("INCORRECT_DATA", "Not a ORC file");
	}
	input.position = end;
	return withStatus(() => {
		const file = openOrc(bytes.subarray(position, end));
		return { file, fields: columnsOf(file) };
	}, openingFailed);
}

/** Reads files; each stripe makes a block. */
export class OrcInput extends InputFormat {
	readonly #converter: ArrowConverter;
	#file: OrcFile | undefined;
	/** The columns that are wanted, by their places in the file. */
	#places: readonly number[] = [];
	#stripe = 0;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		const { allowsMissing, ignoresCase } = settings.orc;
		this.#converter = new ArrowConverter(header, {
			format: "ORC",
			allowsMissing,
			ignoresCase,
			nullIsDefault: settings.nullAsDefault,
			cast: params.cast,
		});
	}

	read(): InputBlock | undefined {
		const file = (this.#file ??= this.#start());
		if (this.#stripe >= file.stripes.length) return undefined;
		const stripe = fromStripe(() => new StripeReader(file, this.#stripe++));
		// Nothing is read behind a stripe without rows.
		if (stripe.rows === 0) {
			this.#stripe = file.stripes.length;
			return undefined;
		}
		const missing = this.settings.defaultsForOmittedFields ? this.missing : undefined;
		const columns = fromStripe(() => this.#converter.convert(stripe.batch(this.#places), missing));
		return this.finishBlock(columns, stripe.rows);
	}

	#start(): OrcFile {
		const { file, fields } = openFile(this.input);
		const { ignoresCase } = this.settings.orc;
		const known = (name: string): string => (ignoresCase ? lower(name) : name);
		const wanted = new Set<string>();
		for (const { name } of this.header) {
			wanted.add(known(name));
			const [table, rest] = splitName(name);
			if (rest !== "") wanted.add(known(table));
		}
		this.#places = [...fields.keys()].filter((place) => wanted.has(known(fields[place]!.name)));
		this.#stripe = 0;
		return file;
	}

	override reset(): void {
		super.reset();
		this.#file = undefined;
	}
}

/** Reads the columns out of the footer. */
export class OrcSchemaReader implements SchemaReader {
	readonly rowsRead = 0;
	readonly isDone = true;
	readonly hasFixedOrder = false;
	readonly #settings: FormatSettings;

	constructor(settings: FormatSettings) {
		this.#settings = settings;
	}

	read(input: ByteReader): Header {
		return headerFromArrow(openFile(input).fields, "ORC", this.#settings.orc.skipsUnsupported, this.#settings);
	}
}
