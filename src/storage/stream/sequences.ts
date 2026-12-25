import type { Files } from "../files.ts";
import { compareRanges, type IdempotentKey, type SequenceRange } from "../mergetree/sequence-info.ts";

/** Records of the log whose rows are not in the parts, or not all of them. */
export interface MissingRange {
	readonly start: number;
	readonly end: number;
	/** Set if some parts of the range are there: how many it has, and which ones are not there. */
	readonly parts?: { readonly count: number; readonly missing: readonly number[] };
}

export interface MissingRanges {
	/** In the order of the log. */
	readonly ranges: readonly MissingRange[];
	/** The rows of all records up to this one are there. */
	readonly committed: number;
	/** The last record that has rows in a part. Everything after it is missing. */
	readonly last: number;
}

/** More partitions than any one block is split into. A larger number is a sign of a broken file. */
const mostParts = 1 << 16;

/** What of a range is not there, if anything. `group` has the ranges with the same start. */
function missingOf(group: readonly SequenceRange[]): MissingRange | undefined {
	const [{ start, end, parts }] = group as [SequenceRange];
	const isConsistent = group.every((range) => range.end === end && range.parts === parts);
	const present = new Set(group.map(({ index }) => index));
	if (isConsistent && present.size === Math.max(parts, 1)) return undefined;
	if (isConsistent && parts === 0) return undefined;
	if (!isConsistent || parts < 0 || parts > mostParts || group.some(({ index }) => index < 0 || index >= parts)) return { start, end };
	const missing: number[] = [];
	for (let index = 0; index < parts; index++) if (!present.has(index)) missing.push(index);
	return { start, end, parts: { count: parts, missing } };
}

/** Finds the records that have to be read again after a crash. `ranges` are those of all parts; records up to `committed` are in them. */
export function missingRanges(ranges: readonly SequenceRange[], committed: number): MissingRanges {
	// Merged parts keep one range even if it is not needed any more. The records between it and the next one are not missing.
	const sorted = ranges.filter((range) => range.end > committed).sort(compareRanges);
	const missing: MissingRange[] = [];
	let next = committed + 1;
	let end = committed;
	// All rows of the records up to this one are read again.
	let readAgain = committed;
	for (let i = 0; i < sorted.length; ) {
		const { start } = sorted[i]!;
		const group: SequenceRange[] = [];
		while (sorted[i]?.start === start) group.push(sorted[i++]!);
		if (end + 1 < start) missing.push({ start: end + 1, end: start - 1 });
		const found = missingOf(group);
		if (found) {
			if (found.end > readAgain) missing.push(found);
			if (!found.parts) readAgain = Math.max(readAgain, found.end);
		} else if (start === next) next = group[0]!.end + 1;
		// Ranges overlap if records were written twice. Those of the longer one are there.
		end = Math.max(end, group[0]!.end);
	}
	return { ranges: missing, committed: next - 1, last: Math.max(end, committed) };
}

/** Names of blocks that were inserted lately, so that a block that comes twice is taken once. The oldest names are forgotten first. */
export class SeenKeys {
	#most: number;
	readonly #keys = new Map<string, number>();

	constructor(most: number, keys: Iterable<IdempotentKey> = []) {
		this.#most = most;
		for (const { name, time } of keys) this.add(name, time);
	}

	get size(): number {
		return this.#keys.size;
	}

	/** Returns false if another record had the name. */
	add(name: string, sn: number): boolean {
		const at = this.#keys.get(name);
		if (at !== undefined) return at === sn;
		while (this.#keys.size > 0 && this.#keys.size >= this.#most) this.#keys.delete(this.#keys.keys().next().value!);
		this.#keys.set(name, sn);
		return true;
	}

	/** Those of records up to `sn`. */
	upTo(sn: number, most: number = this.#most): SeenKeys {
		const keys = [...this.#keys].filter(([, at]) => at <= sn);
		return new SeenKeys(
			most,
			keys.map(([name, time]) => ({ name, time })),
		);
	}
}

/** The newest names in a list with names that are there several times. */
export function newestKeys(keys: Iterable<IdempotentKey>, most: number): IdempotentKey[] {
	const bySn = new Map<number, IdempotentKey>();
	for (const key of keys) if (!bySn.has(key.time)) bySn.set(key.time, key);
	const sorted = [...bySn.values()].sort((a, b) => a.time - b.time);
	return sorted.slice(Math.max(0, sorted.length - most));
}

/** `committed_sn.txt`: up to which record of the log the parts of a shard are complete. It may be behind. */
export class CommittedSequence {
	readonly #files: Files;
	readonly #path: string;
	/** What the file says; -1 if there is none. */
	saved: number;

	constructor(files: Files, folder: string) {
		this.#files = files;
		this.#path = `${folder}/committed_sn.txt`;
		this.saved = files.exists(this.#path) ? parse(new TextDecoder().decode(files.read(this.#path))) : -1;
	}

	save(sn: number): void {
		if (sn === this.saved) return;
		this.#files.write(this.#path, new TextEncoder().encode(`1\n${sn}`), { sync: true });
		this.saved = sn;
	}
}

/**
 * `command_sn.txt`: the last record that made a mutation, and the last block that was there before. If the server ends before the
 * record is committed, this tells whether the mutation has begun, so that no row is changed twice.
 */
export class BegunCommand {
	readonly #files: Files;
	readonly #path: string;

	constructor(files: Files, folder: string) {
		this.#files = files;
		this.#path = `${folder}/command_sn.txt`;
	}

	save(sn: number, lastBlock: number): void {
		this.#files.write(this.#path, new TextEncoder().encode(`1\n${sn}\n${lastBlock}`), { sync: true });
	}

	/** The last block before the command of a record; nothing if it has not begun. */
	lastBlockBefore(sn: number): number | undefined {
		if (!this.#files.exists(this.#path)) return undefined;
		const [version, saved, block] = new TextDecoder().decode(this.#files.read(this.#path)).split("\n");
		return version === "1" && Number(saved) === sn && block !== undefined ? Number(block) : undefined;
	}
}

function parse(text: string): number {
	const [version, sn] = text.split("\n");
	return version === "1" && /^-?\d+$/.test(sn ?? "") ? Number(sn) : -1;
}
