import { arenaRows } from "../aggregates/arena-values.ts";
import type { Column, ColumnArray, ColumnNullable, ColumnString, ColumnTuple, ColumnVector } from "../columns/index.ts";
import { Block, type Header, type NameAndType } from "../common/block.ts";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import { toDbError } from "../common/errors.ts";
import type { Dictionary } from "../dictionaries/dictionary.ts";
import { whenReady } from "../functions/not-ready.ts";
import type { Engine, QueryContext } from "../interpreter/context.ts";
import { executeQuery } from "../interpreter/execute.ts";
import { backQuote } from "../parser/index.ts";
import { backgroundContext } from "../storage/background-context.ts";
import { type ArrayType, type DataType, type NullableType, type TupleType, types } from "../types/index.ts";
import { fromJavaScript, isNumber, shapeOf, toJavaScript } from "./javascript/convert.ts";
import { toNumbers } from "./numbers.ts";
import type { CodeQuestion, QuestionAnswer, Wire } from "./wire.ts";

const eventTime = "_tp_time";
const sequence = "_tp_sn";

/** Lets the code of users read and write dictionaries that ask their source for each key. */

const failedToLoad: QuestionAnswer = { kind: "problem", text: "Failed to load dictionary" };

interface Opened {
	readonly dictionary: Dictionary;
	/** The table that it reads, with its database. */
	readonly table: { readonly database: string; readonly name: string };
	/** The columns of that table that can be written. */
	readonly stored: Header;
	/** The first column of that table, which Proton takes for the key. */
	readonly first: string;
}

export function dictionaryAnswers(engine: Engine, tellsMissing: boolean): (question: CodeQuestion) => Promise<QuestionAnswer> {
	async function open(name: string): Promise<Opened | undefined> {
		const context = backgroundContext(engine);
		try {
			const dictionary = await whenReady(() => engine.dictionaries.get(encodeUtf8(name), context.session.currentDatabase));
			if (!/^(ComplexKey)?Direct$/.test(dictionary.typeName)) return undefined;
			const [, database, table] = /^timeplus: ([^.]*)\.(.*?)(, where: .*)?$/s.exec(dictionary.source.description) ?? [];
			const found = database !== undefined && engine.catalog.database(database)?.table(table!);
			if (!found) return undefined;
			const stored = found.metadata.columns.physical.filter((column) => column.name !== sequence);
			return { dictionary, table: { database, name: table! }, stored, first: stored[0]!.name };
		} catch (error) {
			engine.log("error", "CacheDictionaryBridge", `Failed to load dictionary '${encodeUtf8(name)}': ${toDbError(error).message}`);
			return undefined;
		}
	}

	async function find({ dictionary }: Opened, keys: readonly Wire[], names: readonly string[]): Promise<QuestionAnswer> {
		const { structure } = dictionary;
		const isText = keys[0]!.kind === "text" && keys.length === 1;
		const { keyTypes } = structure;
		if (isText) structure.checkKeyTypes([types.string]);
		const context = backgroundContext(engine);
		const columns = keys.map((key, i) => fromJavaScript(key, keyTypes[i]!));
		const wanted = names.map(encodeUtf8);
		const attributes = wanted.filter((name) => structure.indexOf(name) >= 0);
		const { values, missing } = await whenReady(() => dictionary.valuesAndMissing(attributes, columns, context));
		const isMissing = missing.includes(1);
		const rows = Uint32Array.from(missing, (mark, row) => (mark === 1 ? missing.length : row));
		/** Keys that are not there have the default values of the types. */
		const blanked = (column: Column, type: DataType): Column => {
			if (!isMissing) return column;
			const builder = type.builder(missing.length);
			for (const [row, from] of rows.entries()) {
				if (from === row) builder.appendFrom(column, row);
				else builder.appendDefault();
			}
			return builder.finish();
		};
		const given = wanted.map((name) => {
			const part = structure.keyNames.indexOf(name);
			if (part >= 0) return rawWire(blanked(columns[part]!, keyTypes[part]!), keyTypes[part]!, context);
			const attribute = attributes.indexOf(name);
			if (attribute < 0) return undefined;
			const { type } = structure.attribute(name);
			return rawWire(blanked(values[attribute]!.full(), type), type, context);
		});
		return { kind: "found", found: tellsMissing ? missing.map((mark) => 1 - mark) : undefined, columns: given };
	}

	async function insert({ table, stored }: Opened, wires: readonly Wire[], count: number): Promise<QuestionAnswer> {
		try {
			const columns = stored.map(({ name, type }, i) => {
				if (name === eventTime) return { name, type, column: type.columnOf(new Array(count).fill(BigInt(Date.now()))) };
				return { name, type, column: fromJavaScript(wires[i]!, type) };
			});
			const target = `${backQuote(table.database)}.${backQuote(table.name)}`;
			const query = `INSERT INTO ${target} (${stored.map(({ name }) => backQuote(name)).join(", ")}) VALUES`;
			const { insert: running } = await executeQuery(query, backgroundContext(engine));
			await running!.write(new Block(columns, count));
			await running!.finish();
			return { kind: "inserted", isDone: true };
		} catch (error) {
			engine.log("error", "CacheDictionaryBridge", `Error inserting to backend storage: ${toDbError(error).message}`);
			return { kind: "inserted", isDone: false };
		}
	}

	return async (question) => {
		const opened = await open(question.dictionary);
		if (!opened) return failedToLoad;
		const { dictionary, stored, first } = opened;
		const { structure } = dictionary;
		const described = ({ name, type }: NameAndType) => ({ name: decodeUtf8(name), shape: shapeOf(type) });
		try {
			switch (question.ask) {
				case "open": {
					const isSimple = structure.id !== undefined;
					const names = [...(isSimple ? [first] : structure.keyNames), ...structure.attributes.map(({ name }) => name)];
					return {
						kind: "open",
						dictionary: {
							isSimple,
							keys: structure.keyHeader.map(described),
							columns: names.map(decodeUtf8),
							stored: stored.map(described),
							count: dictionary.elementCount,
						},
					};
				}
				case "find":
					return await find(opened, question.keys, question.names);
				case "insert":
					return await insert(opened, question.columns, question.count);
			}
		} catch (error) {
			return { kind: "problem", text: decodeUtf8(`DB::Exception: ${toDbError(error).message}`) };
		}
	};
}

const integers: ReadonlySet<string> = new Set(["bool", "enum8", "enum16", "date", "date32", "datetime"]);

/** Values as they are stored, which is what these functions give, whatever the type makes of them. */
function rawWire(column: Column, type: DataType, context: QueryContext): Wire {
	if (integers.has(type.id)) return { kind: "number", data: (column as ColumnVector).data };
	switch (type.id) {
		case "string": {
			// a string ends at the first zero
			const texts = types.string.columnOf(Array.from({ length: column.size }, (_, row) => (column.get(row) as string).split("\0", 1)[0]!));
			return toJavaScript(texts, types.string, context);
		}
		case "datetime64":
			return { kind: "date", data: toNumbers((column as ColumnVector).data as BigInt64Array) };
		case "array": {
			const { offsets, data } = column as ColumnArray;
			const start = offsets[0]!;
			const items = data.slice(start, offsets[offsets.length - 1]!);
			return { kind: "array", offsets: offsets.map((offset) => offset - start), data: rawWire(items, (type as ArrayType).nested, context) };
		}
		case "nullable": {
			const { nested, nulls } = column as ColumnNullable;
			return { kind: "nullable", nulls, data: rawWire(nested, (type as NullableType).nested, context) };
		}
		case "tuple": {
			const { elements } = column as ColumnTuple;
			const { elements: inner } = type as TupleType;
			return { kind: "tuple", elements: elements.map((element, i) => rawWire(element, inner[i]!, context)), size: column.size };
		}
		case "fixed_string":
			return toJavaScript(column, type, context);
	}
	return isNumber(type) ? toJavaScript(column, type, context) : binaryValues(column);
}

/** Other values are strings of their bytes. */
function binaryValues(column: Column): Wire {
	const rows = arenaRows([column]);
	const texts = Array.from({ length: column.size }, (_, row) => {
		rows.load(row);
		return bytesToString(rows.bytes.subarray(rows.start, rows.end));
	});
	const { offsets, chars } = types.string.columnOf(texts) as ColumnString;
	return { kind: "text", offsets, chars };
}
