import { type Column, ColumnFixedString, type ColumnString, type ColumnVector, concatColumns } from "../../columns/index.ts";
import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { type DataType, isNullable, types } from "../../types/index.ts";
import { Dictionary, type DictionaryArguments, type Found } from "../dictionary.ts";
import { readSubnet, type Subnet, SubnetIndex, subnetText } from "../ip-subnets.ts";
import { ArenaSize, addStrings, valueSize } from "../memory.ts";
import { registerComplexLayout } from "./registry.ts";

/** Bytes of what Proton has for each attribute besides its values, and for each subnet besides its address. */
const ATTRIBUTE_BYTES = 88 + 24;
const SUBNET_BYTES = 17;
const ARENA_BYTES = 440;

const typeError = (message: string): DbError => new DbError("TYPE_MISMATCH", message);

const isAddress = (type: DataType): boolean => ["ipv4", "uint32", "ipv6", "fixed_string(16)"].includes(type.name);

/** The addresses of a column as four words each. Those of ipv4 are written as ones of ipv6. */
function addressWords(column: Column): Uint32Array {
	const words = new Uint32Array(4 * column.size);
	if (column instanceof ColumnFixedString) {
		const { buffer, byteOffset, byteLength } = column.chars;
		const view = new DataView(buffer, byteOffset, byteLength);
		for (let i = 0; i < words.length; i++) words[i] = view.getUint32(4 * i);
		return words;
	}
	const { data } = column as ColumnVector;
	for (let row = 0; row < column.size; row++) {
		words[4 * row + 2] = 0xffff;
		words[4 * row + 3] = data[row] as number;
	}
	return words;
}

/** Keys are subnets, and an address finds the smallest one that it is in. */
class IpTrieDictionary extends Dictionary {
	readonly typeName = "Trie";
	#subnets = new SubnetIndex([]);
	/** The attributes, and behind them the key if it can be read like one. */
	#columns: readonly Column[] = [];

	constructor(args: DictionaryArguments) {
		super(args);
		for (const { type, hierarchical } of this.#attributes) {
			if (isNullable(type)) {
				const message = `${this.fullName}: array or nullable attributes not supported for dictionary of type Trie`;
				throw new DbError("UNSUPPORTED_METHOD", message);
			}
			if (hierarchical) throw typeError(`${this.fullName}: hierarchical attributes not supported for dictionary of type Trie`);
		}
	}

	get #attributes() {
		const { attributes, key, keyIsReadable } = this.structure;
		return keyIsReadable ? [...attributes, ...key!] : attributes;
	}

	async load(): Promise<void> {
		const subnets: Subnet[] = [];
		const parts: Column[][] = [];
		for await (const { columns, rows } of await this.source.loadAll()) {
			const [keys, ...values] = columns.map(({ column }) => column.full());
			for (let row = 0; row < rows; row++) subnets.push(readSubnet((keys as ColumnString).get(row)));
			parts.push(values);
		}
		this.#subnets = new SubnetIndex(subnets);
		const { isShort } = this.#subnets;
		this.#columns = this.#attributes.map(({ type }, i) => {
			if (i >= this.structure.attributes.length) {
				return type.columnOf(subnets.map(({ words, prefix }) => subnetText(words, 0, prefix, isShort)));
			}
			return parts.length === 0 ? type.createColumn() : concatColumns(parts.map((part) => part[i]!));
		});
		this.checkRows();
	}

	/** Keys stay as they are: an address, which can have the length of a prefix behind it. */
	override convertKeys(columns: readonly Column[], given: readonly DataType[]): Column[] {
		if (given.length > 2 || given.length === 0) throw typeError("Expected a single IP address or IP with mask");
		if (!isAddress(given[0]!)) {
			throw typeError("Key does not match, expected either ipv4 (or uint32) or ipv6 (or fixed_string(16))");
		}
		if (given.length > 1 && !given[1]!.equals(types.uint8)) throw typeError("Mask do not match, expected uint8");
		return [...columns];
	}

	find([addresses, prefixes]: readonly Column[]): Found {
		const subnets = this.#subnets;
		const words = addressWords(addresses!);
		const places = new Int32Array(addresses!.size);
		if (prefixes && addresses instanceof ColumnFixedString === subnets.isShort) {
			throw typeError(`Expected a ${subnets.isShort ? "uint32" : "fixed_string(16)"} IP column`);
		}
		for (let row = 0; row < places.length; row++) {
			const prefix = prefixes && (prefixes.get(row) as number) + (subnets.isShort ? 96 : 0);
			places[row] = prefix === undefined ? subnets.find(words, 4 * row) : subnets.findSame(words, 4 * row, prefix);
		}
		for (let row = 0; row < places.length; row++) if (places[row]! >= 0) places[row] = subnets.rows[places[row]!]!;
		return { places, column: (attribute) => this.#columns[attribute]! };
	}

	/** Whether there is any subnet with an address, no matter what the prefix is. */
	override hasKeys([addresses]: readonly Column[], context: QueryContext): Uint8Array {
		return super.hasKeys([addresses!], context);
	}

	protected override columnOf(name: string, found: Found): Column {
		return found.column(this.#attributes.findIndex((attribute) => attribute.name === name));
	}

	*read(names: readonly string[], maxBlockSize: number): Iterable<Block> {
		const { rows, size } = this.#subnets;
		const [key] = this.structure.keyHeader;
		for (let start = 0; start < size; start += maxBlockSize) {
			const numbers = rows.subarray(start, start + maxBlockSize);
			const columns = names.map((name) => {
				if (name === key!.name) {
					return { ...key!, column: key!.type.columnOf(Array.from(numbers, (_, i) => this.#subnets.textOf(start + i))) };
				}
				const index = this.structure.indexOf(name);
				this.count(numbers.length, 0);
				return { name, type: this.structure.attributes[index]!.type, column: this.#columns[index]!.gather(numbers) };
			});
			yield new Block(columns, numbers.length);
		}
	}

	/** Rows with the same subnet are counted too. */
	get elementCount(): number {
		return this.#columns[0]?.size ?? 0;
	}

	override get loadFactor(): number {
		return this.elementCount / this.elementCount;
	}

	get bytesAllocated(): number {
		const rows = this.elementCount;
		const capacity = rows === 0 ? 0 : 2 ** Math.ceil(Math.log2(rows));
		let bytes = this.#subnets.size * (SUBNET_BYTES + (this.#subnets.isShort ? 4 : 16));
		for (const [i, { nullValue, type }] of this.#attributes.entries()) {
			bytes += ATTRIBUTE_BYTES + capacity * valueSize(nullValue);
			if (type.id !== "string") continue;
			const arena = new ArenaSize();
			addStrings([arena], new Uint8Array(rows), [this.#columns[i]], 0, rows);
			bytes += ARENA_BYTES + arena.bytes;
		}
		return bytes;
	}
}

registerComplexLayout("ip_trie", (args) => {
	if (args.config.structure.key?.length !== 1) {
		throw new DbError("BAD_ARGUMENTS", "Dictionary of layout 'ip_trie' has to have one 'key'");
	}
	return new IpTrieDictionary(args);
});
