import { DbError } from "../../common/errors.ts";
import { backQuote } from "../../parser/index.ts";
import type { Disk, Reservation } from "./disk.ts";

export const DEFAULT = "default";

export type LoadBalancing = "round_robin" | "least_used";

export interface VolumeOptions {
	readonly name: string;
	readonly disks: readonly Disk[];
	/** `SINGLE_DISK` for tables that name a disk and no policy. */
	readonly type?: "JBOD" | "SINGLE_DISK";
	/** Larger parts go to another volume; 0 if there is no limit. */
	readonly maxPartSize?: number;
	/** New parts go at once to the place that a `TTL` names, if that is here. */
	readonly movesOnInsert?: boolean;
	readonly avoidsMerges?: boolean;
	/** From 1; volumes without a number come last. */
	readonly priority?: number | undefined;
	readonly loadBalancing?: LoadBalancing;
	/** Milliseconds until the least used disk is looked for again. */
	readonly leastUsedTtl?: number;
}

/** Disks that count as one place. */
export class Volume {
	readonly name: string;
	readonly disks: readonly Disk[];
	readonly type: "JBOD" | "SINGLE_DISK";
	readonly maxPartSize: number;
	readonly movesOnInsert: boolean;
	readonly priority: number | undefined;
	readonly #avoidsMerges: boolean;
	readonly #loadBalancing: LoadBalancing;
	readonly #leastUsedTtl: number;
	/** What `SYSTEM START MERGES` or `STOP MERGES` said last about this volume. */
	mergesAllowed: boolean | undefined;
	#next = 0;
	#bySize: { disk: Disk; free: number }[] = [];
	#sorted = Number.NEGATIVE_INFINITY;

	constructor(options: VolumeOptions) {
		this.name = options.name;
		this.disks = options.disks;
		this.type = options.type ?? "JBOD";
		this.maxPartSize = options.maxPartSize ?? 0;
		this.movesOnInsert = options.movesOnInsert ?? true;
		this.priority = options.priority;
		this.#avoidsMerges = options.avoidsMerges ?? false;
		this.#loadBalancing = options.loadBalancing ?? "round_robin";
		this.#leastUsedTtl = options.leastUsedTtl ?? 60_000;
	}

	get avoidsMerges(): boolean {
		return this.mergesAllowed === undefined ? this.#avoidsMerges : !this.mergesAllowed;
	}

	/** Keeps space for a part on one of the disks. */
	reserve(bytes: number): Reservation | undefined {
		if (this.maxPartSize !== 0 && bytes > this.maxPartSize) return undefined;
		if (this.#loadBalancing === "round_robin") {
			const { disks } = this;
			const start = this.#next++;
			for (let i = 0; i < disks.length; i++) {
				const reservation = disks[(start + i) % disks.length]!.reserve(bytes);
				if (reservation) return reservation;
			}
			return undefined;
		}
		const now = performance.now();
		if (this.#leastUsedTtl === 0 || now - this.#sorted >= this.#leastUsedTtl) {
			this.#sorted = now;
			this.#bySize = this.disks.map((disk) => ({ disk, free: disk.unreserved }));
		}
		const least = this.#bySize.reduce((best, other) => (other.free > best.free ? other : best));
		const reservation = least.disk.reserve(bytes);
		least.free = least.disk.unreserved;
		return reservation;
	}

	get unreserved(): number {
		return Math.max(0, ...this.disks.map((disk) => disk.unreserved));
	}

	has(disk: Disk): boolean {
		return this.disks.includes(disk);
	}
}

const wrongConfiguration = (message: string): DbError => new DbError("INVALID_CONFIG_PARAMETER", message);

/** Where the parts of a table go: volumes that are filled one after the other. */
export class StoragePolicy {
	readonly name: string;
	readonly volumes: readonly Volume[];
	/** Parts go on to the next volume when less than this share of a disk is free. */
	readonly moveFactor: number;

	constructor(name: string, volumes: readonly Volume[], moveFactor = volumes.length > 1 ? 0.1 : 0) {
		const given = volumes.flatMap(({ priority }) => priority ?? []).sort((a, b) => a - b);
		if (given.some((priority, i) => priority === given[i - 1])) {
			throw wrongConfiguration("volume_priority values must be unique across the policy");
		}
		if (given.length > 0 && (given[0] !== 1 || given.at(-1) !== given.length)) {
			throw wrongConfiguration("volume_priority values must cover the range from 1 to N (lowest priority specified) without gaps");
		}
		if (volumes.length === 0) {
			throw new DbError("NO_ELEMENTS_IN_CONFIG", `Storage policy ${backQuote(name)} must contain at least one volume.`);
		}
		if (moveFactor > 1) {
			throw new DbError(
				"LOGICAL_ERROR",
				`Disk move factor have to be in [0., 1.] interval, but set to ${moveFactor} in storage policy ${backQuote(name)}`,
			);
		}
		this.name = name;
		const last = Number.POSITIVE_INFINITY;
		this.volumes = [...volumes].sort((a, b) => ((a.priority ?? last) < (b.priority ?? last) ? -1 : a.priority === b.priority ? 0 : 1));
		this.moveFactor = moveFactor;
		this.#checkNames(
			"Volume",
			this.volumes.map((volume) => volume.name),
		);
		this.#checkNames(
			"Disk",
			this.disks.map((disk) => disk.name),
		);
	}

	#checkNames(what: string, names: readonly string[]): void {
		const twice = names.find((name, i) => names.indexOf(name) !== i);
		if (twice === undefined) return;
		throw new DbError(
			"EXCESSIVE_ELEMENT_IN_CONFIG",
			`${what} names must be unique in storage policy ${backQuote(this.name)} (${backQuote(twice)} is duplicated)`,
		);
	}

	get disks(): readonly Disk[] {
		return this.volumes.flatMap(({ disks }) => disks);
	}

	disk(name: string): Disk | undefined {
		return this.disks.find((disk) => disk.name === name);
	}

	volume(name: string): Volume | undefined {
		return this.volumes.find((volume) => volume.name === name);
	}

	/** The place of a disk among the volumes, or -1. */
	volumeIndexOf(disk: Disk): number {
		return this.volumes.findIndex((volume) => volume.has(disk));
	}

	/** Keeps space in the first volume that has it. */
	reserve(bytes: number, firstVolume = 0): Reservation | undefined {
		for (let i = firstVolume; i < this.volumes.length; i++) {
			const reservation = this.volumes[i]!.reserve(bytes);
			if (reservation) return reservation;
		}
		return undefined;
	}

	/** The most that can be written to a single disk. */
	get unreserved(): number {
		return Math.max(...this.volumes.map(({ unreserved }) => unreserved));
	}

	/** Parts are moved between disks in the background. */
	get hasMoves(): boolean {
		return this.disks.length > 1;
	}

	/** Throws if a table that uses this policy cannot go on with another one. */
	checkReplacement(other: StoragePolicy): void {
		const fail = (what: string): DbError =>
			new DbError("BAD_ARGUMENTS", `New storage policy ${backQuote(this.name)} shall contain ${what} of old one`);
		for (const { name, disks } of this.volumes) {
			const same = other.volume(name);
			if (!same) throw fail("volumes");
			if (!disks.every((disk) => same.disks.some((candidate) => candidate.name === disk.name))) throw fail("disks");
		}
	}
}
