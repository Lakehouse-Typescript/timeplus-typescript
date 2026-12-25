import type { Header, NameAndType } from "../common/block.ts";
import type { ByteReader } from "../common/bytes.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { finishJsonType, JsonInference, unifyFieldTypes } from "../serialization/infer-type.ts";
import { skipByteOrderMark, skipSpaces, tryByte } from "../serialization/read-text.ts";
import { type DataType, types } from "../types/index.ts";
import type { HeaderOptions } from "./field-input.ts";
import { JsonArrayReader } from "./json-input.ts";
import {
	comma,
	expectComma,
	expectObjectStart,
	inferArray,
	inferObject,
	readFieldName,
	readMetadata,
	semicolon,
	tryArrayStart,
	tryObjectEnd,
} from "./json-parts.ts";
import { FieldSchemaReader, type FoundType, NamedSchemaReader, type SchemaReader } from "./schema-reader.ts";

/** Finding the types of the columns in rows of JSON. */

export class JsonEachRowSchemaReader extends NamedSchemaReader {
	protected readonly info: JsonInference;
	protected isFirst = true;
	#isInBrackets = false;

	constructor(settings: FormatSettings) {
		super(settings);
		this.info = new JsonInference();
	}

	protected rowFields(): readonly NameAndFound[] | undefined {
		const { input } = this;
		if (this.isFirst) {
			skipByteOrderMark(input);
			this.#isInBrackets = tryArrayStart(input);
			this.isFirst = false;
		} else {
			skipSpaces(input);
			if (this.#isInBrackets && tryByte(input, 93)) return [];
			if (tryByte(input, semicolon)) return [];
			tryByte(input, comma);
		}
		skipSpaces(input);
		return input.atEnd ? undefined : inferObject(input, this.settings, this.info);
	}

	protected override unify(pair: DataType[]): void {
		unifyFieldTypes(pair, this.settings, "JSON", this.info);
	}

	protected override finish(type: DataType): DataType {
		return finishJsonType(type, this.settings, this.info);
	}
}

interface NameAndFound {
	readonly name: string;
	readonly type: FoundType;
}

export class JsonObjectSchemaReader extends JsonEachRowSchemaReader {
	protected override rowFields(): readonly NameAndFound[] | undefined {
		const { input } = this;
		if (this.isFirst) expectObjectStart(input);
		if (input.atEnd || tryObjectEnd(input)) return undefined;
		if (!this.isFirst) expectComma(input);
		this.isFirst = false;
		readFieldName(input, this.settings);
		return inferObject(input, this.settings, this.info);
	}

	protected override get fixedColumns(): Header {
		const { columnForObjectName: name } = this.settings.json;
		return name === "" ? [] : [{ name, type: types.string }];
	}
}

export class JsonCompactSchemaReader extends FieldSchemaReader {
	readonly #info: JsonInference;
	#isFirst = true;

	constructor(settings: FormatSettings, lines: HeaderOptions, inStrings: boolean) {
		const info = new JsonInference();
		super(settings, new JsonArrayReader(settings, inStrings), "JSON", lines, info);
		this.#info = info;
	}

	protected override rowTypes(): FoundType[] {
		const { input } = this;
		skipSpaces(input);
		if (!this.#isFirst && !tryByte(input, comma)) tryByte(input, semicolon);
		this.#isFirst = false;
		skipSpaces(input);
		return input.atEnd ? [] : inferArray(input, this.settings, this.#info);
	}

	protected override finish(type: DataType): DataType {
		return finishJsonType(type, this.settings, this.#info);
	}
}

/** Documents that name their columns themselves. */
export class MetadataSchemaReader implements SchemaReader {
	readonly rowsRead = 0;
	readonly hasFixedOrder: boolean;
	readonly #settings: FormatSettings;

	constructor(settings: FormatSettings, hasFixedOrder: boolean) {
		this.#settings = settings;
		this.hasFixedOrder = hasFixedOrder;
	}

	read(input: ByteReader): Header {
		skipByteOrderMark(input);
		expectObjectStart(input);
		return readMetadata(input, this.#settings);
	}
}

/** Formats whose columns are always the same. */
export class FixedSchemaReader implements SchemaReader {
	readonly rowsRead = 0;
	readonly hasFixedOrder = true;
	readonly #columns: readonly NameAndType[];

	constructor(columns: readonly NameAndType[]) {
		this.#columns = columns;
	}

	read(): Header {
		return this.#columns;
	}
}
