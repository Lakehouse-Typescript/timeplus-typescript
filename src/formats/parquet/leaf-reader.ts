import { widthOf } from "./decoders.ts";
import type { DataPage, PageReader } from "./pages.ts";
import type { Leaf } from "./schema.ts";
import { FixedValues, TextValues, type Values } from "./values.ts";

/** What some rows have in one column of the file. */
export interface LeafRows {
	/** Values and nulls; the entries of all lists together. */
	readonly slots: number;
	readonly values: Values;
	/** 1 for slots that are null; undefined if there are none. */
	readonly nulls: Uint8Array | undefined;
	/** The levels, for columns inside of lists. */
	readonly levels: number;
	readonly definitions: Uint8Array;
	readonly repetitions: Uint8Array;
}

function grown(bytes: Uint8Array, size: number): Uint8Array {
	if (size <= bytes.length) return bytes;
	const larger = new Uint8Array(Math.max(size, bytes.length * 2));
	larger.set(bytes);
	return larger;
}

const noLevels = new Uint8Array(0);

/** Reads a column of a row group piece by piece. */
export class LeafReader {
	readonly #leaf: Leaf;
	readonly #pages: PageReader;
	/** From this definition level on there is a slot: the innermost list around the column has an entry. */
	readonly #slotLevel: number;
	readonly #width: number | undefined;
	#page: DataPage | undefined;
	/** The levels of the page that were read. */
	#position = 0;

	constructor(leaf: Leaf, slotLevel: number, pages: PageReader) {
		this.#leaf = leaf;
		this.#slotLevel = slotLevel;
		this.#pages = pages;
		this.#width = widthOf(leaf);
	}

	/** Makes sure that there are values left on the page. */
	#hasPage(): boolean {
		while (!this.#page || this.#position === this.#page.count) {
			this.#page = this.#pages.next();
			this.#position = 0;
			if (!this.#page) return false;
		}
		return true;
	}

	/** Reads the next rows; fewer if there are no more. */
	read(rows: number): LeafRows {
		const width = this.#width;
		const values = width === undefined ? new TextValues(rows) : new FixedValues(width, rows);
		return this.#leaf.maxRepetition > 0 ? this.#readLists(rows, values) : this.#readFlat(rows, values);
	}

	#readFlat(rows: number, values: Values): LeafRows {
		const { maxDefinition } = this.#leaf;
		let nulls: Uint8Array | undefined;
		let slots = 0;
		while (slots < rows && this.#hasPage()) {
			const { count, definitions, decoder } = this.#page!;
			const from = this.#position;
			const step = Math.min(count - from, rows - slots);
			let present = step;
			if (definitions) {
				present = 0;
				for (let i = from, stop = from + step; i < stop; i++) if (definitions[i] === maxDefinition) present++;
			}
			decoder.read(present, values, slots);
			if (present < step) {
				nulls ??= new Uint8Array(rows);
				for (let i = 0; i < step; i++) nulls[slots + i] = definitions![from + i] === maxDefinition ? 0 : 1;
				values.spread(slots, step, present, nulls);
			}
			slots += step;
			this.#position += step;
		}
		return { slots, values, nulls: nulls?.subarray(0, slots), levels: 0, definitions: noLevels, repetitions: noLevels };
	}

	#readLists(rows: number, values: Values): LeafRows {
		const { maxDefinition } = this.#leaf;
		const slotLevel = this.#slotLevel;
		let definitions: Uint8Array = new Uint8Array(rows);
		let repetitions: Uint8Array = new Uint8Array(rows);
		let nulls: Uint8Array | undefined;
		let levels = 0;
		let slots = 0;
		let started = 0;
		let isWhole = false;
		while (!isWhole && this.#hasPage()) {
			const page = this.#page!;
			const from = this.#position;
			const pageRepetitions = page.repetitions!;
			const pageDefinitions = page.definitions!;
			let stop = from;
			// Every level 0 starts a row; the one that starts the row too many is the end.
			for (; stop < page.count; stop++) {
				if (pageRepetitions[stop] !== 0 && started > 0) continue;
				if (started === rows) {
					isWhole = true;
					break;
				}
				started++;
			}
			const count = stop - from;
			definitions = grown(definitions, levels + count);
			repetitions = grown(repetitions, levels + count);
			definitions.set(pageDefinitions.subarray(from, stop), levels);
			repetitions.set(pageRepetitions.subarray(from, stop), levels);
			levels += count;
			let present = 0;
			let step = 0;
			for (let i = from; i < stop; i++) {
				const definition = pageDefinitions[i]!;
				if (definition >= slotLevel) step++;
				if (definition === maxDefinition) present++;
			}
			values.reserve(slots + step);
			page.decoder.read(present, values, slots);
			if (present < step || nulls) {
				nulls = grown(nulls ?? new Uint8Array(0), slots + step);
				for (let i = from, slot = slots; i < stop; i++) {
					const definition = pageDefinitions[i]!;
					if (definition >= slotLevel) nulls[slot++] = definition === maxDefinition ? 0 : 1;
				}
				if (present < step) values.spread(slots, step, present, nulls);
			}
			slots += step;
			this.#position = stop;
		}
		return { slots, values, nulls: nulls?.subarray(0, slots), levels, definitions, repetitions };
	}
}
