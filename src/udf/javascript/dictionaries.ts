import type { CodeQuestion, OpenDictionary, QuestionAnswer, Shape, Wire } from "../wire.ts";

/** What {@link dictionaryFunctions} needs of the kernel that it belongs to. */
export interface DictionaryTools {
	/** Asks the engine, and waits for the answer. Absent where nobody can wait. */
	readonly ask: ((question: CodeQuestion) => QuestionAnswer) | undefined;
	/** The values of a column. */
	toList(column: Wire, start: number, end: number): unknown[];
	targetFor(shape: Shape, capacity: number): { add(value: unknown): void; finish(): Wire };
	/** The text of an error of Proton; undefined for one that the code of the user has thrown. */
	problemOf(error: unknown): string | undefined;
}

/**
 * The functions with which JavaScript code reads and writes dictionaries: `getValue`, `setValue` and so on. Like the kernel, this is
 * sent as text and must not use anything from outside of itself, nor iterators, which the code can replace. Errors are plain strings,
 * as in Proton.
 */
export function dictionaryFunctions({
	ask,
	toList,
	targetFor,
	problemOf,
}: DictionaryTools): Record<string, (...args: unknown[]) => unknown> {
	const { isArray } = Array;
	const { keys: keysOf } = Object;
	const { isFinite } = Number;
	const { trunc } = Math;
	const Big = BigInt;
	const Text = String;
	const Keys = BigInt64Array;
	const { exec } = RegExp.prototype;
	const { apply, defineProperty } = Reflect;
	const TWO_64 = 18446744073709551616n;
	const numberText = /^[ \t\n\v\f\r]*([+-]?)(\d+)/;

	type Row = Record<string, unknown>;
	type Answer<Kind extends QuestionAnswer["kind"]> = Extract<QuestionAnswer, { kind: Kind }>;

	/** An error of Proton that shows inside of another one. */
	class Problem {
		readonly text: string;
		constructor(text: string) {
			this.text = text;
		}
	}
	const bad = (text: string): never => {
		throw new Problem(text);
	};

	const isObject = (value: unknown): value is object => (typeof value === "object" && value !== null) || typeof value === "function";
	/** Sets a property as an own one, whatever its name is. */
	const put = (object: object, name: string, value: unknown): void => {
		defineProperty(object, name, { value, writable: true, enumerable: true, configurable: true });
	};
	function has(object: object, name: string): boolean {
		try {
			return name in object;
		} catch {
			return false;
		}
	}

	function asked<Kind extends QuestionAnswer["kind"]>(kind: Kind, question: CodeQuestion): Answer<Kind> {
		if (!ask) throw "Failed to load dictionary";
		const answer = ask(question);
		if (answer.kind === "problem") throw answer.text;
		if (answer.kind !== kind) throw "Failed to load dictionary";
		return answer as Answer<Kind>;
	}

	const open = (dictionary: string): OpenDictionary => asked("open", { ask: "open", dictionary }).dictionary;

	/** The number of a simple key. */
	function keyNumber(key: unknown): bigint {
		if (typeof key === "number") {
			if (isFinite(key) && key >= 0 && key < 2 ** 64) return Big(trunc(key));
			throw "Simple dictionary key must be a non-negative finite number within uint64 range";
		}
		if (typeof key !== "string") throw "Simple key dictionary requires numeric or string representation of numeric key";
		const parts = apply(exec, numberText, [key]) as RegExpExecArray | null;
		const number = parts ? Big(parts[2]!) : TWO_64;
		if (number >= TWO_64) throw "String dictionary key is not a valid unsigned integer";
		return parts![1] === "-" && number > 0n ? TWO_64 - number : number;
	}

	/** Columns out of keys that are strings, or objects with all parts of the key. */
	function complexKeys({ keys }: OpenDictionary, count: number, isBatch: boolean, read: (index: number) => unknown): Wire[] {
		const first = read(0);
		if (typeof first === "string") {
			const target = targetFor({ kind: "text" }, count);
			target.add(first);
			for (let i = 1; i < count; i++) {
				const key = read(i);
				if (typeof key !== "string") bad("All keys must be of the same type (string)");
				target.add(key);
			}
			if (keys.length > 1) bad(`Key column '${keys[1]!.name}' not found in provided columns`);
			return [target.finish()];
		}
		if (!isObject(first) || isArray(first)) bad(isBatch ? "Keys must be strings or objects" : "Key must be a string or object");
		const targets: ReturnType<typeof targetFor>[] = [];
		for (let i = 0; i < keys.length; i++) targets[i] = targetFor(keys[i]!.shape, count);
		for (let row = 0; row < count; row++) {
			const key = row === 0 ? first : read(row);
			if (!isObject(key) || isArray(key)) return bad("All keys must be of the same type (object)");
			for (let i = 0; i < keys.length; i++) addPart(key, keys[i]!.name, targets[i]!);
		}
		const columns: Wire[] = [];
		for (let i = 0; i < targets.length; i++) columns[i] = targets[i]!.finish();
		return columns;
	}

	function addPart(key: object, name: string, target: { add(value: unknown): void }): void {
		if (!has(key, name)) bad(`Key object missing required property: ${name}`);
		let value: unknown;
		try {
			value = (key as Row)[name];
		} catch {
			bad(`Failed to read key property '${name}' (a property getter threw)`);
		}
		try {
			target.add(value);
		} catch (error) {
			bad(`Failed to convert key property '${name}': DB::Exception: ${problemOf(error) ?? Text(error)}`);
		}
	}

	/** The columns of a dictionary for some keys. */
	function keyColumns(opened: OpenDictionary, count: number, isBatch: boolean, read: (index: number) => unknown): Wire[] {
		if (opened.isSimple) {
			const numbers = new Keys(count);
			for (let i = 0; i < count; i++) numbers[i] = keyNumber(read(i));
			return [{ kind: "number", data: numbers }];
		}
		try {
			return complexKeys(opened, count, isBatch, read);
		} catch (error) {
			if (error instanceof Problem) throw `Error preparing ${isBatch ? "batch keys" : "key"}: DB::Exception: ${error.text}`;
			throw error;
		}
	}

	/** The names of a projection, or those of all columns. */
	function wantedColumns({ columns }: OpenDictionary, projection: unknown): readonly string[] {
		if (!isArray(projection)) return columns;
		const names: string[] = [];
		for (let i = 0; i < projection.length; i++) {
			const name = projection[i];
			try {
				names[i] = `${name}`;
			} catch {
				throw "Projection column names must be strings";
			}
		}
		return names;
	}

	/** An object for each key, or null for one that is not there. */
	function lookUp(dictionary: string, keys: readonly Wire[], count: number, names: readonly string[]): (Row | null)[] {
		const { found, columns } = asked("found", { ask: "find", dictionary, keys, names });
		const values: (unknown[] | undefined)[] = [];
		for (let i = 0; i < names.length; i++) values[i] = columns[i] && toList(columns[i]!, 0, count);
		const rows: (Row | null)[] = [];
		for (let row = 0; row < count; row++) {
			if (found && found[row] === 0) {
				rows[row] = null;
				continue;
			}
			const object: Row = {};
			for (let i = 0; i < names.length; i++) if (values[i]) put(object, names[i]!, values[i]![row]);
			rows[row] = object;
		}
		return rows;
	}

	/** The properties of a row and of its key together. `item` is where it is in a batch. */
	function completeRow({ isSimple, keys }: OpenDictionary, key: unknown, value: object, item: string): Row {
		const row: Row = {};
		const names = keysOf(value);
		for (let i = 0; i < names.length; i++) put(row, names[i]!, (value as Row)[names[i]!]);
		if (isSimple) {
			const { name } = keys[0]!;
			if (!has(row, name)) put(row, name, +Text(keyNumber(key)));
			return row;
		}
		if (!isObject(key)) throw "Dictionary keys must be objects for complex key dictionaries";
		for (let i = 0; i < keys.length; i++) {
			const { name } = keys[i]!;
			if (has(row, name)) continue;
			if (!has(key, name)) throw `Missing required key field${item}: ${name}`;
			put(row, name, (key as Row)[name]);
		}
		return row;
	}

	function defaultOf(shape: Shape): unknown {
		switch (shape.kind) {
			case "text":
				return "";
			case "array":
				return [];
			case "nullable":
				return null;
			case "tuple": {
				const value: Row = {};
				for (let i = 0; i < shape.names.length; i++) put(value, shape.names[i]!, defaultOf(shape.of[i]!));
				return value;
			}
			default:
				return 0;
		}
	}

	/** The value of a column, or the default if there is none that fits. */
	function storedValue(row: Row, name: string, shape: Shape): unknown {
		try {
			const value = name in row ? row[name] : undefined;
			if (value === null || value === undefined) return defaultOf(shape);
			targetFor(shape, 1).add(value);
			return value;
		} catch {
			return defaultOf(shape);
		}
	}

	function insert(dictionary: string, { stored }: OpenDictionary, rows: readonly Row[]): boolean {
		const columns: Wire[] = [];
		for (let i = 0; i < stored.length; i++) {
			const { name, shape } = stored[i]!;
			const target = targetFor(shape, rows.length);
			for (let row = 0; row < rows.length; row++) target.add(storedValue(rows[row]!, name, shape));
			columns[i] = target.finish();
		}
		return asked("inserted", { ask: "insert", dictionary, columns, count: rows.length }).isDone;
	}

	return {
		getCardinality(dictionary) {
			if (typeof dictionary !== "string") throw "Dictionary name argument required";
			return open(dictionary).count;
		},
		getValue(...args) {
			const dictionary = args[0];
			if (args.length < 2 || typeof dictionary !== "string") throw "getValue requires dictionary name and key arguments";
			const opened = open(dictionary);
			const names = wantedColumns(opened, args[2]);
			const keys = keyColumns(opened, 1, false, () => args[1]);
			return lookUp(dictionary, keys, 1, names)[0];
		},
		batchGetValues(dictionary, keys, projection) {
			if (typeof dictionary !== "string" || !isArray(keys)) throw "batchGetValues requires dictionary name and keys array";
			const count = keys.length;
			if (count === 0) return [];
			const opened = open(dictionary);
			const names = wantedColumns(opened, projection);
			const read = (index: number): unknown => {
				try {
					return keys[index];
				} catch (error) {
					if (opened.isSimple) throw error;
					return bad(`Failed to read key at index ${index} (a property getter threw)`);
				}
			};
			return lookUp(dictionary, keyColumns(opened, count, true, read), count, names);
		},
		setValue(dictionary, key, value) {
			if (typeof dictionary !== "string" || !isObject(value)) throw "setValue requires dictionary name, key, and value object";
			const opened = open(dictionary);
			return insert(dictionary, opened, [completeRow(opened, key, value, "")]);
		},
		batchSetValues(dictionary, keys, values) {
			if (typeof dictionary !== "string" || !isArray(keys) || !isArray(values)) {
				throw "batchSetValues requires dictionary name, keys array, and values array";
			}
			const count = keys.length;
			if (count !== values.length) throw "Keys and values arrays must have the same length";
			if (count === 0) return true;
			const opened = open(dictionary);
			const rows: Row[] = [];
			for (let i = 0; i < count; i++) {
				const key = keys[i];
				const value = values[i];
				if (!isObject(value)) throw `batchSetValues values[${i}] must be an object`;
				rows[i] = completeRow(opened, key, value, ` in item ${i}`);
			}
			return insert(dictionary, opened, rows);
		},
	};
}
