import type { Header, NameAndType } from "../common/block.ts";
import { stringToBytes } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { parseColumns } from "../parser/index.ts";
import type { EscapingRule, FormatSettings } from "../serialization/index.ts";
import {
	inferField,
	isCompleteType,
	type JsonInference,
	nullableEverywhere,
	typesAreEqual,
	unifyFieldTypes,
} from "../serialization/infer-type.ts";
import { skipByteOrderMark } from "../serialization/read-text.ts";
import {
	type DataType,
	isNullable,
	makeType,
	parseType,
	removeLowCardinality,
	removeNullable,
	tryLeastSupertype,
	types,
} from "../types/index.ts";
import { readStringByRule } from "./escaping-rules.ts";
import { type FieldReader, type HeaderOptions, isTypeName } from "./field-input.ts";
import type { Awaitable } from "./input-format.ts";

/** Finds the names and the types of the columns in some data. */
export interface SchemaReader {
	readonly rowsRead: number;
	/** True if more data would change nothing, because they name their columns. */
	readonly isDone?: boolean;
	/** False for formats like JSON, in which the order of the columns says nothing. */
	readonly hasFixedOrder: boolean;
	read(input: ByteReader, maxRows: number): Awaitable<Header>;
}

/** A type that was found, or nothing if there was no telling. */
export type FoundType = DataType | undefined;

/** The type of text whose kind cannot be made out, for formats in which every field is text first of all. */
export function defaultTypeOfRule(rule: EscapingRule): FoundType {
	return rule === "CSV" || rule === "Escaped" || rule === "Raw" ? types.string : undefined;
}

function hintsOf(settings: FormatSettings): Map<string, DataType> {
	const hints = new Map<string, DataType>();
	if (settings.schemaInferenceHints === "") return hints;
	try {
		for (const { name, type } of parseColumns(settings.schemaInferenceHints)) if (type) hints.set(name, makeType(type));
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		hints.clear();
	}
	return hints;
}

/** Goes through rows and brings together the types that their fields have. */
export abstract class RowSchemaReader implements SchemaReader {
	readonly hasFixedOrder: boolean = true;
	rowsRead = 0;
	protected readonly settings: FormatSettings;
	protected readonly hints: ReadonlyMap<string, DataType>;
	protected readonly defaultType: FoundType;
	protected input!: ByteReader;

	constructor(settings: FormatSettings, defaultType?: FoundType) {
		this.settings = settings;
		this.hints = hintsOf(settings);
		this.defaultType = defaultType;
	}

	read(input: ByteReader, maxRows: number): Header {
		this.input = input;
		if (maxRows === 0) {
			throw new DbError(
				"BAD_ARGUMENTS",
				"Cannot read rows to determine the schema, the maximum number of rows to read is set to 0. Most likely setting input_format_max_rows_to_read_for_schema_inference is set to 0",
			);
		}
		return this.readRows(maxRows);
	}

	protected abstract readRows(maxRows: number): Header;

	/** The type of a field for which none can be found. */
	protected defaultTypeOf(_field: number): FoundType {
		return this.defaultType;
	}

	/** Changes two types that differ so that they are the same, if there is a way. */
	protected unify(pair: DataType[], _field: number): void {
		const common = tryLeastSupertype(pair);
		if (common) pair[0] = pair[1] = common;
	}

	/** Gives a type its last form. */
	protected finish(type: DataType): DataType {
		return type;
	}

	/** The type for a column that had one type in the earlier rows and has another in this one. */
	protected combine(type: FoundType, next: FoundType, name: string, row: number, field = 0): FoundType {
		if (!type) return next;
		if (!next || type.equals(next)) return type;
		const pair = [type, next];
		this.unify(pair, field);
		if (typesAreEqual(pair)) return pair[0];
		const defaultType = this.defaultTypeOf(field);
		if (defaultType) return defaultType;
		throw new DbError(
			"TYPE_MISMATCH",
			`Automatically defined type ${pair[0]!.name} for column '${name}' in row ${row} differs from type defined by previous rows: ${pair[1]!.name}. You can specify the type for this column using setting schema_inference_hints`,
		);
	}

	protected finalType(type: FoundType, name: string, field = 0, rows = this.rowsRead): DataType {
		const finished = type && this.finish(type);
		let result = finished;
		if (!finished || !isCompleteType(finished)) {
			const defaultType = this.defaultTypeOf(field);
			if (!defaultType) {
				throw new DbError(
					"ONLY_NULLS_WHILE_READING_SCHEMA",
					`Cannot determine type for column '${name}' by first ${rows} rows of data, most likely this column contains only Nulls or empty Arrays/Maps. You can specify the type for this column using setting schema_inference_hints. If your data contains complex JSON objects, try enabling one of the settings allow_experimental_object_type/input_format_json_read_objects_as_strings`,
				);
			}
			result = defaultType;
		}
		return this.settings.schemaInferenceMakeColumnsNullable ? nullableEverywhere(result!, this.settings) : result!;
	}
}

export function splitNames(names: string): string[] {
	if (names === "") return [];
	return names.split(",").map((name) => name.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, "") || name);
}

export const noRows = (): DbError => new DbError("EMPTY_DATA_PASSED", "Cannot read rows from the data");

/** Rows in which only the places of the fields say which column they belong to. */
export abstract class OrderedSchemaReader extends RowSchemaReader {
	protected names: string[];

	constructor(settings: FormatSettings, defaultType?: FoundType) {
		super(settings, defaultType);
		this.names = splitNames(settings.columnNamesForSchemaInference);
	}

	/** The types of the fields of the next row; nothing if there are no more rows. */
	protected abstract rowTypes(): FoundType[];

	protected readRows(maxRows: number): Header {
		const found = this.rowTypes();
		if (this.names.length === 0) this.names = found.map((_, i) => `c${i + 1}`);
		else if (this.names.length !== found.length) {
			throw new DbError(
				"INCORRECT_DATA",
				`The number of column names ${this.names.length} differs with the number of types ${found.length}`,
			);
		}
		const { names, hints } = this;
		names.forEach((name, i) => {
			found[i] = hints.get(name) ?? found[i];
		});
		for (this.rowsRead = 1; this.rowsRead < maxRows; this.rowsRead++) {
			const next = this.rowTypes();
			if (next.length === 0) break;
			this.combineRow(found, next, names, this.rowsRead);
		}
		if (found.length === 0) throw noRows();
		return found.map((type, i) => ({ name: names[i]!, type: hints.get(names[i]!) ?? this.finalType(type, names[i]!, i) }));
	}

	protected combineRow(found: FoundType[], next: readonly FoundType[], names: readonly string[], row: number): void {
		if (next.length !== found.length) throw new DbError("INCORRECT_DATA", "Rows have different amount of values");
		next.forEach((type, i) => {
			if (type && !this.hints.has(names[i]!)) found[i] = this.combine(found[i], type, String(i + 1), row, i);
		});
	}
}

/** Rows whose fields bring the names of their columns. */
export abstract class NamedSchemaReader extends RowSchemaReader {
	override readonly hasFixedOrder: boolean = false;

	/** The fields of the next row; undefined if there are no more rows. */
	protected abstract rowFields(): readonly { readonly name: string; readonly type: FoundType }[] | undefined;

	/** Columns that are there whatever the rows hold. */
	protected get fixedColumns(): Header {
		return [];
	}

	protected readRows(maxRows: number): Header {
		const { hints } = this;
		const found = new Map<string, FoundType>();
		for (const { name, type } of this.rowFields() ?? []) found.set(name, hints.get(name) ?? type);
		for (this.rowsRead = 1; this.rowsRead < maxRows; this.rowsRead++) {
			const fields = this.rowFields();
			if (!fields) break;
			for (const { name, type } of fields) {
				if (!found.has(name)) found.set(name, hints.get(name) ?? type);
				else if (!hints.has(name)) found.set(name, this.combine(found.get(name), type, name, this.rowsRead));
			}
		}
		if (found.size === 0) throw noRows();
		const columns: NameAndType[] = [...this.fixedColumns];
		for (const [name, type] of found) columns.push({ name, type: hints.get(name) ?? this.finalType(type, name) });
		return columns;
	}
}

const isText = (type: FoundType): boolean => type !== undefined && removeNullable(removeLowCardinality(type)).id === "string";
const isOnlyNull = (type: DataType): boolean => isNullable(type) && type.nested.id === "nothing";
const allText = (row: readonly FoundType[]): boolean => row.every(isText);
const hasOther = (row: readonly FoundType[]): boolean => row.some((type) => type && !isText(type) && !isOnlyNull(type));

/** Rows that a {@link FieldReader} can take apart, maybe behind lines with names and types. */
export class FieldSchemaReader extends OrderedSchemaReader {
	protected readonly reader: FieldReader;
	protected readonly rule: EscapingRule;
	protected readonly info: JsonInference | undefined;
	readonly #options: HeaderOptions;
	isDone = false;
	#waiting: FoundType[] | undefined;

	constructor(settings: FormatSettings, reader: FieldReader, rule: EscapingRule, options: HeaderOptions, info?: JsonInference) {
		super(settings, defaultTypeOfRule(rule));
		this.reader = reader;
		this.rule = rule;
		this.info = info;
		this.#options = options;
	}

	protected override readRows(maxRows: number): Header {
		const { reader } = this;
		const { names, types: hasTypes, detect, isBinary } = this.#options;
		reader.input = this.input;
		if ((names || hasTypes) && !isBinary) skipByteOrderMark(this.input);
		reader.skipPrefix();
		let columnNames = names ? reader.readNames() : [];
		let typeNames: string[] = [];
		if (hasTypes) {
			reader.betweenRows();
			typeNames = reader.readTypes();
		}
		if (!names && !hasTypes && detect) [columnNames, typeNames] = this.#detectHeader();
		if (typeNames.length > 0) {
			if (typeNames.length !== columnNames.length) {
				throw new DbError(
					"INCORRECT_DATA",
					`The number of column names ${columnNames.length} differs with the number of types ${typeNames.length}`,
				);
			}
			this.isDone = true;
			return typeNames.map((name, i) => ({ name: columnNames[i]!, type: parseType(name) }));
		}
		if (columnNames.length > 0) this.names = columnNames;
		return super.readRows(maxRows);
	}

	/** The fields of the next row as they stand there; nothing if there are no more rows. */
	protected fields(): string[] {
		return this.reader.input.atEnd ? [] : this.reader.readFields();
	}

	protected typesOf(fields: readonly string[]): FoundType[] {
		return fields.map((field) => inferField(stringToBytes(field), this.settings, this.rule, this.info));
	}

	protected override rowTypes(): FoundType[] {
		const waiting = this.#waiting;
		this.#waiting = undefined;
		return waiting ?? this.typesOf(this.fields());
	}

	protected override unify(pair: DataType[], field: number): void {
		if (this.info) unifyFieldTypes(pair, this.settings, this.rule, this.info);
		else super.unify(pair, field);
	}

	/** Tells if the first row has names: all of its fields are text, and those of the rows behind it are not. */
	#detectHeader(): [names: string[], types: string[]] {
		const first = this.fields();
		if (first.length === 0) return [[], []];
		const firstTypes = this.typesOf(first);
		this.#waiting = firstTypes;
		if (!allText(firstTypes)) return [[], []];
		const second = this.fields();
		if (second.length === 0) return [[], []];
		const secondTypes = this.typesOf(second);
		let found = secondTypes;
		let hasTypes = allText(secondTypes) && this.#namesOf(second).every(isTypeName);
		let row = 2;
		if (hasTypes) {
			found = this.typesOf(this.fields());
			if (found.length > 0) row++;
			else {
				hasTypes = false;
				found = secondTypes;
			}
		}
		const names = first.map((_, i) => `c${i + 1}`);
		for (;;) {
			if (hasOther(found)) {
				this.#waiting = found;
				return [this.#namesOf(first), hasTypes ? this.#namesOf(second) : []];
			}
			if (allText(found)) {
				this.#waiting = found;
				return [[], []];
			}
			const next = this.typesOf(this.fields());
			if (next.length === 0) {
				this.#waiting = firstTypes;
				return [[], []];
			}
			row++;
			if (next.length !== found.length) throw new DbError("INCORRECT_DATA", "Rows have different amount of values");
			if (names.length !== found.length) {
				throw new DbError("INCORRECT_DATA", `The number of column names ${names.length} differs from the number of types ${found.length}`);
			}
			next.forEach((type, i) => {
				found[i] = this.combine(found[i], type, names[i]!, row);
			});
		}
	}

	#namesOf(fields: readonly string[]): string[] {
		return fields.map((field) => readStringByRule(new ByteReader(stringToBytes(field)), this.rule, this.settings));
	}
}
