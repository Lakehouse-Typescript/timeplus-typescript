import type { ArrayBuilder } from "../../columns/index.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { type ArrayType, isArray } from "../../types/index.ts";
import { splitName } from "../arrow/from-arrow.ts";
import type { CellReader } from "../input-format.ts";
import type { AvroDecoder } from "./decoder.ts";
import { type AvroNode, resolved } from "./schema.ts";
import { dropBehind, type ValueOptions, valueReader, valueSkipper } from "./values.ts";

const join = (path: string, name: string): string => (path === "" ? name : `${path}.${name}`);

/**
 * Reads records into the columns of a header. Names of columns can be paths into records, into the branches of unions,
 * and into arrays of records, whose fields are columns of arrays then.
 */
export class RecordReader {
	readonly #cells: readonly CellReader[];
	readonly #options: ValueOptions;
	/** 1 for the columns that the last row had. */
	readonly #isRead: Uint8Array;
	readonly #isFound: Uint8Array;
	readonly #read: () => void;
	readonly #skippers = new Map<string, { skip: () => void }>();

	constructor(cells: readonly CellReader[], schema: AvroNode, decoder: AvroDecoder, nullIsDefault: boolean, settings: FormatSettings) {
		this.#cells = cells;
		this.#options = { decoder, nullIsDefault, settings };
		this.#isRead = new Uint8Array(cells.length);
		this.#isFound = new Uint8Array(cells.length);
		if (schema.type !== "record") throw new DbError("TYPE_MISMATCH", "Root schema must be a record");
		this.#read = this.#reader(schema, "");
		if (settings.avro.allowsMissing) return;
		const lacking = this.#isFound.indexOf(0);
		if (lacking >= 0) throw new DbError("THERE_IS_NO_COLUMN", `Field ${cells[lacking]!.name} not found in Avro schema`);
	}

	/** Appends a row to each column, and tells which of them have only a default value. */
	readRow(markMissing: (column: number) => void): void {
		const isRead = this.#isRead.fill(0);
		const cells = this.#cells;
		const size = cells[0]?.builder.size ?? 0;
		this.#read();
		for (let i = 0; i < cells.length; i++) {
			const { builder } = cells[i]!;
			if (builder.size === size) builder.appendDefault();
			if (isRead[i] === 0) markMissing(i);
		}
	}

	#skipper(node: AvroNode): () => void {
		return valueSkipper(node, this.#options.decoder, this.#skippers);
	}

	#reader(node: AvroNode, path: string): () => void {
		const cells = this.#cells;
		if (node.type === "symbolic") {
			return cells.some(({ name }) => name.startsWith(path)) ? this.#reader(resolved(node), path) : this.#skipper(resolved(node));
		}
		const column = cells.findIndex(({ name }) => name === path);
		if (column >= 0) {
			const { name, type, builder } = cells[column]!;
			const isRead = this.#isRead;
			try {
				const read = valueReader(node, type, builder, this.#options);
				this.#isFound[column] = 1;
				return () => {
					isRead[column] = read() ? 1 : 0;
				};
			} catch (error) {
				throw toDbError(error).addMessage(`column ${name}`);
			}
		}
		const { leaves, names } = node;
		switch (node.type) {
			case "record": {
				const reads = leaves.map((leaf, i) => this.#reader(leaf, join(path, names[i]!)));
				return () => {
					for (const read of reads) read();
				};
			}
			case "union": {
				const { decoder } = this.#options;
				const reads = leaves.map((leaf) => this.#reader(leaf, join(path, leaf.name?.simple ?? leaf.type)));
				return () => {
					const read = reads[decoder.index()];
					if (!read) throw new DbError("INCORRECT_DATA", "Union index out of boundary");
					read();
				};
			}
			case "array":
				return (leaves[0]!.type === "record" && this.#nestedReader(leaves[0]!, path)) || this.#skipper(node);
			default:
				return this.#skipper(node);
		}
	}

	/** Reads an array of records into columns with the names `path.field`, if there are some. */
	#nestedReader({ leaves, names }: AvroNode, path: string): (() => void) | undefined {
		const cells = this.#cells;
		const columns = cells.filter(({ name }) => splitName(name)[0] === path && splitName(name)[1] !== "");
		if (columns.length === 0 || columns.some(({ type }) => !isArray(type))) return undefined;
		const { decoder } = this.#options;
		const isRead = this.#isRead;
		const arrays: ArrayBuilder[] = [];
		const reads = leaves.map((leaf, i) => {
			const column = cells.findIndex(({ name }) => name === `${path}.${names[i]}`);
			if (column < 0) return this.#skipper(leaf);
			const { type, builder } = cells[column]!;
			this.#isFound[column] = 1;
			const array = builder as ArrayBuilder;
			arrays.push(array);
			const read = valueReader(leaf, (type as ArrayType).nested, array.data, this.#options);
			return () => {
				isRead[column] = read() ? 1 : 0;
			};
		});
		return () => {
			const sizes = arrays.map(({ data }) => data.size);
			try {
				for (let count = decoder.items(); count !== 0; count = decoder.items()) {
					for (let i = 0; i < count; i++) for (const read of reads) read();
				}
			} catch (error) {
				for (const [i, { data }] of arrays.entries()) dropBehind(data, sizes[i]!);
				throw error;
			}
			for (const array of arrays) array.commit();
		};
	}
}
