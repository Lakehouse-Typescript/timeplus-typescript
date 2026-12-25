import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { sipHash128 } from "../../common/hash/index.ts";
import type { Files, OpenFile } from "../files.ts";
import type { DataPart } from "./part.ts";
import { PartName } from "./part-name.ts";

const ADDED = 1;
const DROPPED = 2;

/** Says of a new part which rows it has, or that it came with a token that a client chose. */
export function blockIdOf({ content, name }: DataPart, token: string): string {
	const input = new ByteWriter();
	if (token) input.text(token);
	else if (content.memory) {
		input.text("data.bin");
		input.append(content.memory.hash);
	} else {
		for (const [file, { uncompressed }] of content.checksums.entries()) {
			if (!file.endsWith(".bin")) continue;
			input.u64(BigInt(file.length));
			input.text(file);
			input.u64(BigInt(uncompressed?.size ?? 0));
			input.append(uncompressed?.hash ?? new Uint8Array(16));
		}
	}
	const hash = sipHash128(input.view());
	return `${name.partition}_${BigInt.asUintN(64, hash)}_${hash >> 64n}`;
}

/** Remembers the last blocks that were inserted, so that the same one is not inserted again after a client has lost the answer. */
export class DeduplicationLog {
	readonly #files: Files;
	readonly #folder: string;
	readonly #withDays: boolean;
	#window: number;
	/** Parts by the id of their block, oldest first. */
	readonly #blocks = new Map<string, PartName>();
	/** Number of entries of each file. */
	readonly #logs = new Map<number, number>();
	#current = 0;
	#output: OpenFile | undefined;

	constructor(files: Files, table: string, window: number, withDays: boolean) {
		this.#files = files;
		this.#folder = `${table}/deduplication_logs`;
		this.#window = window;
		this.#withDays = withDays;
		if (files.exists(this.#folder)) {
			for (const name of files.list(this.#folder)) {
				const match = /^deduplication_log_(\d+)\.txt$/.exec(name);
				if (match) this.#logs.set(Number(match[1]), 0);
			}
		}
		const numbers = [...this.#logs.keys()].sort((a, b) => a - b);
		this.#current = numbers.at(-1) ?? 0;
		if (window === 0) return;
		files.makeFolder(this.#folder);
		for (const number of numbers) this.#logs.set(number, this.#read(number));
		this.#open();
	}

	get isOn(): boolean {
		return this.#window > 0;
	}

	#path(number: number): string {
		return `${this.#folder}/deduplication_log_${number}.txt`;
	}

	#read(number: number): number {
		const lines = bytesToString(this.#files.read(this.#path(number))).split("\n");
		let count = 0;
		for (const line of lines) {
			const [operation, part, block] = line.split("\t");
			if (block === undefined) continue;
			if (Number(operation) === DROPPED) this.#blocks.delete(block);
			else this.#insert(block, PartName.parse(part!, this.#withDays));
			count++;
		}
		return count;
	}

	#insert(block: string, part: PartName): void {
		if (!this.#blocks.has(block) && this.#blocks.size >= this.#window) this.#blocks.delete(this.#blocks.keys().next().value!);
		this.#blocks.set(block, part);
	}

	/** Goes on with a new file if the last one is full, and removes files that nobody needs. */
	#open(): void {
		if (this.#logs.size === 0 || this.#logs.get(this.#current)! >= this.#window * 2) {
			this.#current++;
			this.#logs.set(this.#current, 0);
			this.#output?.sync();
			this.#output?.close();
			this.#output = undefined;
			let sum = 0;
			for (const number of [...this.#logs.keys()].sort((a, b) => b - a)) {
				if (sum > this.#window) {
					this.#files.remove(this.#path(number));
					this.#logs.delete(number);
				} else sum += this.#logs.get(number)!;
			}
		}
		this.#output ??= this.#files.open(this.#path(this.#current), "write");
	}

	#write(operation: number, part: PartName, block: string): void {
		this.#output!.append(stringToBytes(`${operation}\t${part}\t${block}\n`));
		this.#logs.set(this.#current, this.#logs.get(this.#current)! + 1);
	}

	/** Gives the part that has the block already, or takes the new one down. */
	add(block: string, part: PartName): PartName | undefined {
		if (this.#window === 0) return undefined;
		const known = this.#blocks.get(block);
		if (known) return known;
		this.#write(ADDED, part, block);
		this.#insert(block, part);
		this.#open();
		return undefined;
	}

	/** Forgets the blocks of parts that were dropped. */
	drop(dropped: PartName): void {
		if (this.#window === 0) return;
		for (const [block, part] of [...this.#blocks]) {
			if (!dropped.contains(part)) continue;
			this.#write(DROPPED, part, block);
			this.#blocks.delete(block);
			this.#open();
		}
	}

	setWindow(window: number): void {
		this.#window = window;
		if (window === 0) return;
		while (this.#blocks.size > window) this.#blocks.delete(this.#blocks.keys().next().value!);
		this.#files.makeFolder(this.#folder);
		this.#open();
	}

	close(): void {
		this.#output?.close();
		this.#output = undefined;
	}
}
