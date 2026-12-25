import type { Column, ColumnString } from "../../columns/index.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import type { Settings } from "../../common/settings.ts";
import { readValues } from "../../dictionaries/row-bytes.ts";
import { bytesHash } from "../../processors/hash-table/hashes.ts";
import { serializeKeys } from "../../processors/hash-table/packing.ts";
import type { DataType } from "../../types/index.ts";
import { ColdIndex } from "./cold-index.ts";
import { Buffers, Expiry } from "./expiry.ts";
import { KeyRange } from "./key-range.ts";
import { HEADER, type MakeTape, RecordLog, wordAt } from "./record-log.ts";

/** What the settings say about states that do not stay in memory. */
export interface ColdSettings {
	/** `max_hot_keys`: the states of so many keys stay in memory. */
	readonly mostHot: number;
	/** `aggregate_state_ttl_sec` or `join_state_ttl_sec`; 0 is no limit. */
	readonly lifetime: number;
	/** `kv_options` */
	readonly options: string;
}

export function coldSettings(settings: Settings, lifetime: "aggregate_state_ttl_sec" | "join_state_ttl_sec"): ColdSettings {
	return {
		mostHot: settings.number("max_hot_keys") || Number.POSITIVE_INFINITY,
		lifetime: Math.max(settings.number(lifetime), 0),
		options: settings.string("kv_options"),
	};
}

export interface ColdRules extends ColdSettings {
	/** Milliseconds since 1970. */
	readonly now: () => number;
	readonly makeTape: MakeTape;
	/** Shared with other tables; without it a store has buffers of its own. */
	readonly buffers?: Buffers;
}

/** At most so many records are taken out together, or so many bytes. */
const MOST_ROWS = 2 ** 16;
const MOST_BYTES = 2 ** 24;

/** Records that were read together. */
export class ColdRows {
	readonly #output = new ByteWriter(4096);
	/** Where the key of each begins. */
	readonly #keys: number[] = [];
	readonly #ends: number[] = [];
	/** Seconds since 1970 at which each was written. */
	readonly written: number[] = [];
	/** For records that were looked for: which key it was. */
	readonly wanted: number[] = [];

	get size(): number {
		return this.#keys.length;
	}

	get isFull(): boolean {
		return this.size >= MOST_ROWS || this.#output.length >= MOST_BYTES;
	}

	add(bytes: Uint8Array, at: number, wanted: number): void {
		this.written.push(wordAt(bytes, at + 8));
		this.wanted.push(wanted);
		const start = this.#output.length;
		this.#keys.push(start);
		this.#ends.push(start + wordAt(bytes, at + 12));
		this.#output.appendRange(bytes, at + HEADER, at + wordAt(bytes, at));
	}

	keys(types: readonly DataType[]): Column[] {
		const places = Uint32Array.from(this.#keys);
		return types.map((type) => readValues(type.createColumn(), this.#output.bytes, places));
	}

	keyBytes(row: number): Uint8Array {
		return this.#output.bytes.subarray(this.#keys[row]!, this.#ends[row]!);
	}

	/** Reads what was written after the key. */
	contents(row: number): ByteReader {
		return new ByteReader(this.#output.bytes, this.#ends[row]!, this.#keys[row + 1] ?? this.#output.length);
	}

	/** The rows in the order of their keys, as RocksDB would give them. */
	inOrder(): Uint32Array {
		const { bytes } = this.#output;
		return Uint32Array.from(this.#keys.keys()).sort((a, b) => {
			const [left, right] = [this.#keys[a]!, this.#keys[b]!];
			const [leftSize, rightSize] = [this.#ends[a]! - left, this.#ends[b]! - right];
			for (let i = 0; i < leftSize && i < rightSize; i++)
				if (bytes[left + i] !== bytes[right + i]) return bytes[left + i]! - bytes[right + i]!;
			return leftSize - rightSize;
		});
	}
}

function hashesOf(keys: ColumnString): Uint32Array {
	return Uint32Array.from({ length: keys.size }, (_, row) => bytesHash(keys.chars, keys.offsets[row]!, keys.offsets[row + 1]!));
}

/** The states of keys that were not used for a while: in files, or as bytes in memory where there is no disk. */
export class ColdStore {
	readonly expiry: Expiry;
	readonly #buffers: Buffers;
	/** The limit of the last time that old records were dropped. */
	#dropped = -1;
	readonly #log: RecordLog;
	readonly #index = new ColdIndex();
	/** Told about records that get another address. */
	readonly #onMove: ((bytes: Uint8Array, at: number, address: number) => void) | undefined;

	constructor(
		{ lifetime, options, now, makeTape, buffers = new Buffers(options) }: ColdRules,
		onMove?: (bytes: Uint8Array, at: number, address: number) => void,
	) {
		this.expiry = new Expiry(buffers, lifetime, now);
		this.#buffers = buffers;
		this.#log = new RecordLog(makeTape);
		this.#onMove = onMove;
	}

	/** The number of keys. Some of them can be too old already. */
	get size(): number {
		return this.#index.size;
	}

	/**
	 * Puts states away; `fill` writes that of each key. Returns their addresses. The keys must not be here yet. `written` gives when a state
	 * was written before and has not changed since, or 0 if it is written only now.
	 */
	put(
		keys: readonly Column[],
		rows: number,
		written: (row: number) => number,
		fill: (row: number, output: ByteWriter) => void,
	): Float64Array {
		const addresses = new Float64Array(rows);
		if (rows === 0) return addresses;
		const { expiry } = this;
		const texts = serializeKeys(keys, rows);
		const hashes = hashesOf(texts);
		const { time } = expiry;
		const changed: number[] = [];
		let bytes = 0;
		for (let row = 0; row < rows; row++) {
			const before = this.#log.size;
			const old = written(row);
			addresses[row] = this.#add(hashes[row]!, old || time, texts.bytesAt(row), (output) => fill(row, output));
			if (old !== 0) continue;
			// RocksDB has some bytes more for each entry.
			bytes += this.#log.size - before + HEADER;
			changed.push(row);
		}
		const range = KeyRange.of(texts, changed);
		if (range) {
			this.#buffers.empty();
			expiry.write(bytes, range);
		}
		this.dropOld();
		this.#tidy();
		return addresses;
	}

	#add(hash: number, written: number, key: Uint8Array, fill: (output: ByteWriter) => void): number {
		const address = this.#log.write(hash, written, key, fill);
		this.#index.add(hash, address);
		return address;
	}

	/** Puts the state of a key away that another store had, whose key and contents are bytes. */
	putBytes(written: number, key: Uint8Array, contents: Uint8Array): void {
		this.#add(bytesHash(key, 0, key.length), written, key, (output) => output.append(contents));
	}

	/** Forgets what is too old. Only whole files go away; {@link find} and the others look at the rest. */
	dropOld(): void {
		if (this.#dropped === this.expiry.limit) return;
		this.#dropped = this.expiry.limit;
		if (this.#log.dropUpTo((written) => this.expiry.isOver(written))) this.#index.keepOnly((address) => this.#log.has(address));
	}

	/** Writes the records of a file anew if most of them are not needed. */
	#tidy(): void {
		for (let number = this.#log.mostlyDead; number !== undefined; number = this.#log.mostlyDead) {
			let from: number | undefined = 0;
			while (from !== undefined) from = this.#log.readFrom(number, from, (bytes, at, address) => this.#move(bytes, at, address));
			this.#log.remove(number);
		}
	}

	#move(bytes: Uint8Array, at: number, address: number): void {
		const hash = wordAt(bytes, at + 4);
		if (!this.#index.has(hash, address)) return;
		const written = wordAt(bytes, at + 8);
		if (this.expiry.isOver(written)) {
			this.#index.remove(hash, address);
			return;
		}
		const keyEnd = at + HEADER + wordAt(bytes, at + 12);
		const moved = this.#log.write(hash, written, bytes.subarray(at + HEADER, keyEnd), (output) =>
			output.appendRange(bytes, keyEnd, at + wordAt(bytes, at)),
		);
		this.#index.move(hash, address, moved);
		this.#onMove?.(bytes, at, moved);
	}

	/** Finds the states of keys. With `takes` they are not here any more afterwards. */
	find(keys: readonly Column[], rows: number, takes: boolean): ColdRows {
		const found = new ColdRows();
		if (this.size === 0 || rows === 0) return found;
		const texts = serializeKeys(keys, rows);
		const hashes = hashesOf(texts);
		const places: { address: number; row: number }[] = [];
		for (let row = 0; row < rows; row++) this.#index.find(hashes[row]!, (address) => places.push({ address, row }));
		places.sort((a, b) => a.address - b.address);
		this.#log.readEach(
			Float64Array.from(places, ({ address }) => address),
			(bytes, at, address, index) => {
				const { row } = places[index]!;
				if (!isSame(bytes, at, texts.chars, texts.offsets[row]!, texts.offsets[row + 1]!)) return;
				const isOver = this.expiry.isOver(wordAt(bytes, at + 8));
				if (!isOver) found.add(bytes, at, row);
				if (!isOver && !takes) return;
				this.#remove(hashes[row]!, address, wordAt(bytes, at));
			},
		);
		return found;
	}

	/** Reads some records; those that are not here any more are left out. */
	*at(addresses: Float64Array): Generator<ColdRows> {
		const sorted = addresses.slice().sort();
		for (let next = 0; next < sorted.length; ) {
			const rows = new ColdRows();
			const use = (bytes: Uint8Array, at: number, address: number): boolean => {
				this.#collect(rows, bytes, at, address);
				return rows.isFull;
			};
			next = this.#log.readEach(sorted, use, next);
			if (rows.size > 0) yield rows;
		}
	}

	/** Reads some records, which are not here any more then. */
	takeAt(addresses: Float64Array): ColdRows {
		const rows = new ColdRows();
		this.#log.readEach(addresses.slice().sort(), (bytes, at, address) => {
			this.#collect(rows, bytes, at, address);
			this.#remove(wordAt(bytes, at + 4), address, wordAt(bytes, at));
		});
		return rows;
	}

	/** Reads everything, and leaves nothing here. */
	takeAll(): ColdRows {
		return this.takeAt(this.#index.addresses());
	}

	#remove(hash: number, address: number, length: number): void {
		if (this.#index.remove(hash, address)) this.#log.drop(address, length);
	}

	/** Reads all records. Nothing may be added or taken meanwhile. */
	*all(): Generator<ColdRows> {
		let rows = new ColdRows();
		for (const number of this.#log.pieces) {
			let from: number | undefined = 0;
			while (from !== undefined) {
				from = this.#log.readFrom(number, from, (bytes, at, address) => this.#collect(rows, bytes, at, address));
				if (!rows.isFull) continue;
				yield rows;
				rows = new ColdRows();
			}
		}
		if (rows.size > 0) yield rows;
	}

	#collect(rows: ColdRows, bytes: Uint8Array, at: number, address: number): void {
		if (this.#index.has(wordAt(bytes, at + 4), address) && !this.expiry.isOver(wordAt(bytes, at + 8))) rows.add(bytes, at, -1);
	}

	close(): void {
		this.expiry.close();
		this.#log.close();
	}
}

function isSame(bytes: Uint8Array, at: number, chars: Uint8Array, start: number, end: number): boolean {
	const size = end - start;
	if (wordAt(bytes, at + 12) !== size) return false;
	const from = at + HEADER;
	for (let i = 0; i < size; i++) if (bytes[from + i] !== chars[start + i]) return false;
	return true;
}
