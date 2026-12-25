import { DbError } from "../../common/errors.ts";
import type { DataPart } from "./part.ts";
import type { PartName } from "./part-name.ts";

/** Where a new part belongs among those that are there. */
export interface PartPlace {
	/** Parts whose rows are all in the new one. */
	readonly covered: readonly DataPart[];
	/** A part that has all rows of the new one already. */
	readonly covering: DataPart | undefined;
	readonly same: DataPart | undefined;
	/** A part that has some of the rows, which must never happen. */
	readonly crossing: DataPart | undefined;
}

/** The first position whose part does not come before `name`. */
function lowerBound(parts: readonly DataPart[], name: PartName): number {
	let low = 0;
	let high = parts.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (parts[middle]!.name.compare(name) < 0) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** All parts of a table. Lists that were given out never change, so whoever has one can go on with it. */
export class PartSet {
	#active: readonly DataPart[] = [];
	#outdated: readonly DataPart[] = [];
	/** The same parts in the order of their names, once somebody has asked for it. */
	#outdatedByName: DataPart[] | undefined;
	#rows = 0;
	#bytes = 0;
	/** Lists of parts that queries are going to read, and how many queries. */
	readonly #held = new Map<readonly DataPart[], number>();

	/** Parts that make up the table now, by partition and number of the block. */
	get active(): readonly DataPart[] {
		return this.#active;
	}

	/** Parts that were replaced and are not removed yet. */
	get outdated(): readonly DataPart[] {
		return this.#outdated;
	}

	/** Keeps all parts of now, even if they are replaced, until the returned function is called once. */
	hold(): () => void {
		const parts = this.#active;
		this.#held.set(parts, (this.#held.get(parts) ?? 0) + 1);
		return () => {
			const others = this.#held.get(parts)! - 1;
			if (others > 0) this.#held.set(parts, others);
			else this.#held.delete(parts);
		};
	}

	/** Outdated parts that nobody reads or is going to read. */
	get unread(): readonly DataPart[] {
		const held = new Set<DataPart>();
		for (const parts of this.#held.keys()) if (parts !== this.#active) for (const part of parts) held.add(part);
		return this.#outdated.filter((part) => !part.isRead && !held.has(part));
	}

	/** Somebody needs the files of a part. */
	get isRead(): boolean {
		return [this.#active, this.#outdated].some((parts) => parts.some((part) => part.isRead));
	}

	/** The highest level of the outdated parts whose names come between those of two others, or 0. */
	outdatedLevelBetween(left: PartName, right: PartName): number {
		this.#outdatedByName ??= [...this.#outdated].sort((a, b) => a.name.compare(b.name));
		const parts = this.#outdatedByName;
		let level = 0;
		for (let i = lowerBound(parts, left); i < parts.length && parts[i]!.name.compare(right) < 0; i++) {
			if (!parts[i]!.name.equals(left)) level = Math.max(level, parts[i]!.name.level);
		}
		return level;
	}

	get rows(): number {
		return this.#rows;
	}

	get bytes(): number {
		return this.#bytes;
	}

	inPartition(partition: string): DataPart[] {
		return this.#active.filter(({ name }) => name.partition === partition);
	}

	find(name: string): DataPart | undefined {
		return this.#active.find((part) => part.name.toString() === name);
	}

	/** The part that has all rows of `name`. */
	findCovering(name: PartName): DataPart | undefined {
		const { same, covering } = this.placeOf(name);
		return same ?? covering;
	}

	placeOf(name: PartName): PartPlace {
		const parts = this.#active;
		const middle = lowerBound(parts, name);
		let covering: DataPart | undefined;
		let crossing: DataPart | undefined;
		let same: DataPart | undefined;
		const look = (part: DataPart): boolean => {
			if (part.name.equals(name)) same = part;
			if (name.contains(part.name)) return true;
			if (part.name.contains(name)) covering = part;
			else if (!name.isDisjoint(part.name)) crossing = part;
			return false;
		};
		let start = middle;
		while (start > 0 && look(parts[start - 1]!)) start--;
		let end = middle;
		while (end < parts.length && look(parts[end]!)) end++;
		return { covered: parts.slice(start, end).filter((part) => part !== same), covering, same, crossing };
	}

	/** Puts a part in the place of those that it covers, and gives them back. */
	add(part: DataPart): readonly DataPart[] {
		const { covered, covering, same, crossing } = this.placeOf(part.name);
		if (crossing) {
			throw new DbError("LOGICAL_ERROR", `Part ${part.name} intersects part ${crossing.name} (state Active). It is a bug.`);
		}
		if (same) throw new DbError("LOGICAL_ERROR", `Unexpected duplicate part ${part.name}. It is a bug.`);
		if (covering) throw new DbError("LOGICAL_ERROR", `Tried to commit obsolete part ${part.name} covered by ${covering.name}`);
		this.#replace(covered, [part]);
		return covered;
	}

	/** Takes parts away without anything in their place. */
	retire(parts: readonly DataPart[], time = Date.now()): void {
		this.#replace(parts, [], time);
	}

	/** Puts a copy in the place of a part. */
	exchange(part: DataPart, copy: DataPart): void {
		this.#replace([part], [copy]);
	}

	#replace(old: readonly DataPart[], added: readonly DataPart[], time = Date.now()): void {
		const gone = new Set(old);
		const active = gone.size > 0 ? this.#active.filter((part) => !gone.has(part)) : [...this.#active];
		for (const part of added) {
			active.splice(lowerBound(active, part.name), 0, part);
			part.state = "active";
			this.#rows += part.rows;
			this.#bytes += part.bytes;
		}
		for (const part of old) {
			part.state = "outdated";
			part.removed = time;
			this.#rows -= part.rows;
			this.#bytes -= part.bytes;
		}
		this.#active = active;
		if (old.length > 0) this.#setOutdated([...this.#outdated, ...old]);
	}

	/** Adds a part that was replaced before the table was loaded. */
	addOutdated(part: DataPart): void {
		part.state = "outdated";
		part.removed = part.modified;
		this.#setOutdated([...this.#outdated, part]);
	}

	/** Forgets parts whose files are gone. */
	forget(parts: readonly DataPart[]): void {
		const gone = new Set(parts);
		this.#setOutdated(this.#outdated.filter((part) => !gone.has(part)));
	}

	#setOutdated(parts: readonly DataPart[]): void {
		this.#outdated = parts;
		this.#outdatedByName = undefined;
	}

	/** Parts of a table by the name of their partition. */
	byPartition(): Map<string, DataPart[]> {
		const result = new Map<string, DataPart[]>();
		for (const part of this.#active) {
			const list = result.get(part.name.partition);
			if (list) list.push(part);
			else result.set(part.name.partition, [part]);
		}
		return result;
	}
}
