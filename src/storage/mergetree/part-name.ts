import { DbError } from "../../common/errors.ts";

export const MAX_LEVEL = 999999999;
const LEGACY_MAX_LEVEL = 4294967295;

const integer = /^[+-]?\d+$/;

/** What the name of a part says: `partition_min_max_level[_mutation]`, with the first and the last block that it has. */
export class PartName {
	readonly partition: string;
	readonly minBlock: number;
	readonly maxBlock: number;
	/** How often the rows were merged. */
	readonly level: number;
	/** Version of the last mutation that changed the part, or 0. */
	readonly mutation: number;
	/** `20240101_20240131`: the first and the last day, for tables of the old syntax. It stands in the place of the partition. */
	readonly days: string | undefined;
	/** The level was written as 4294967295. */
	readonly #legacyLevel: boolean;

	constructor(partition: string, minBlock: number, maxBlock: number, level: number, mutation = 0, days?: string) {
		this.days = days;
		this.partition = partition;
		this.minBlock = minBlock;
		this.maxBlock = maxBlock;
		this.#legacyLevel = level === LEGACY_MAX_LEVEL;
		this.level = this.#legacyLevel ? MAX_LEVEL : level;
		this.mutation = mutation;
	}

	/** `withDays` is for names that start with two days. */
	static tryParse(name: string, withDays = false): PartName | undefined {
		if (withDays) {
			const days = /^(\d{6})\d\d_(\d{6})\d\d(?=_)/.exec(name);
			if (!days || days[1] !== days[2]) return undefined;
			const rest = PartName.tryParse(days[1] + name.slice(days[0].length));
			return rest && new PartName(rest.partition, rest.minBlock, rest.maxBlock, rest.level, rest.mutation, days[0]);
		}
		const [partition, minBlock, maxBlock, level, mutation, ...more] = name.split("_");
		if (!partition || more.length > 0) return undefined;
		for (const part of [minBlock, maxBlock, level, mutation ?? "0"]) if (part === undefined || !integer.test(part)) return undefined;
		if (Number(minBlock) > Number(maxBlock)) return undefined;
		return new PartName(partition, Number(minBlock), Number(maxBlock), Number(level), Number(mutation ?? 0));
	}

	static parse(name: string, withDays = false): PartName {
		const parsed = PartName.tryParse(name, withDays);
		if (!parsed) throw new DbError("BAD_DATA_PART_NAME", `Unexpected part name: ${name} for format version: ${withDays ? 0 : 1}`);
		return parsed;
	}

	toString(): string {
		const { partition, minBlock, maxBlock, mutation } = this;
		const name = `${this.days ?? partition}_${minBlock}_${maxBlock}_${this.#legacyLevel ? LEGACY_MAX_LEVEL : this.level}`;
		return mutation ? `${name}_${mutation}` : name;
	}

	/** Mutations with a greater version still have to be applied. */
	get dataVersion(): number {
		return this.mutation || this.minBlock;
	}

	/** The name after a mutation. */
	withMutation(version: number): PartName {
		return new PartName(this.partition, this.minBlock, this.maxBlock, this.level, version, this.days);
	}

	/** True if this part has the rows of `other`, by way of merges or mutations. */
	contains(other: PartName): boolean {
		return (
			this.partition === other.partition &&
			this.minBlock <= other.minBlock &&
			this.maxBlock >= other.maxBlock &&
			this.level >= other.level &&
			this.mutation >= other.mutation &&
			((this.minBlock === other.minBlock && this.maxBlock === other.maxBlock) || this.level > other.level || this.level === MAX_LEVEL)
		);
	}

	isDisjoint(other: PartName): boolean {
		return this.partition !== other.partition || this.minBlock > other.maxBlock || this.maxBlock < other.minBlock;
	}

	/** Order by partition and then by blocks. */
	compare(other: PartName): number {
		if (this.partition !== other.partition) return this.partition < other.partition ? -1 : 1;
		return this.minBlock - other.minBlock || this.maxBlock - other.maxBlock || this.level - other.level || this.mutation - other.mutation;
	}

	equals(other: PartName): boolean {
		return this.compare(other) === 0;
	}
}

/** Throws if text given by a user cannot be the id of a partition. */
export function checkPartitionId(id: string): void {
	if (id === "") throw new DbError("INVALID_PARTITION_VALUE", "Partition id is empty");
	if (!/^[-0-9A-Za-z]+$/.test(id)) throw new DbError("INVALID_PARTITION_VALUE", `Invalid partition format: ${id}`);
}

const detachReasons = [
	"broken",
	"unexpected",
	"noquorum",
	"ignored",
	"broken-on-start",
	"clone",
	"attaching",
	"deleting",
	"tmp-fetch",
	"covered-by-broken",
];

export interface DetachedPart {
	/** Name of the folder. */
	readonly folder: string;
	/** Why it was detached; empty if somebody asked for it. */
	readonly reason: string;
	/** Undefined if the name of the folder is not that of a part. */
	readonly name: PartName | undefined;
}

export function parseDetachedName(folder: string, withDays = false): DetachedPart {
	for (const reason of detachReasons) {
		if (folder.startsWith(`${reason}_`)) return { folder, reason, name: PartName.tryParse(folder.slice(reason.length + 1), withDays) };
	}
	const plain = PartName.tryParse(folder, withDays);
	if (plain) return { folder, reason: "", name: plain };
	const separator = folder.indexOf("_");
	const name = separator < 0 ? undefined : PartName.tryParse(folder.slice(separator + 1), withDays);
	return { folder, reason: name ? folder.slice(0, separator) : folder, name };
}
