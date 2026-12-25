import { DbError } from "../../common/errors.ts";
import { formatReadableSize } from "../../common/readable.ts";
import type { Disk, Reservation } from "../disks/disk.ts";
import { type StoragePolicy, Volume } from "../disks/policy.ts";
import type { TableMetadata, TtlDescription } from "../table.ts";
import type { DataPart } from "./part.ts";
import { chooseTtl, type TtlTimes } from "./ttl-info.ts";

/** Space for this many bytes is needed even for the smallest part. */
const leastBytes = 1024 * 1024;

export interface PlaceRequest {
	readonly bytes: number;
	/** The rules that move old rows, and the times of the rows. */
	readonly rules?: readonly TtlDescription[] | undefined;
	readonly moves?: ReadonlyMap<string, TtlTimes>;
	readonly isInsert?: boolean;
	/** The disk to take if no rule wants another one. */
	readonly preferred?: Disk | undefined;
	/** Volumes before this one are left out. */
	readonly firstVolume?: number;
}

/** The disks of a table, and which of them a part goes to. */
export class PartPlaces {
	readonly policy: StoragePolicy;
	/** Has everything that belongs to the table and not to a part. */
	readonly main: Disk;
	readonly #warn: (message: string) => void;

	constructor(policy: StoragePolicy, folder: string, warn: (message: string) => void) {
		this.policy = policy;
		this.#warn = warn;
		const { disks } = policy;
		const version = `${folder}/format_version.txt`;
		this.main = disks.find(({ files }) => files.exists(version)) ?? disks.find((disk) => !disk.isFixed) ?? disks[0]!;
	}

	get disks(): readonly Disk[] {
		return this.policy.disks;
	}

	/** Disks where files can be made, renamed and removed. */
	get writable(): readonly Disk[] {
		return this.disks.filter((disk) => !disk.isFixed);
	}

	/** Nothing in the table can change. */
	get isFixed(): boolean {
		return this.disks.every((disk) => disk.isFixed);
	}

	/** The disk of a part. For a part in memory it is where its files would go. */
	diskOf({ files }: DataPart): Disk {
		return this.disks.find((disk) => disk.files === files) ?? this.main;
	}

	volumeIndexOf(part: DataPart): number {
		return this.policy.volumeIndexOf(this.diskOf(part));
	}

	/** Merges leave parts alone that are on some volumes. */
	avoidsMerges(part: DataPart): boolean {
		return this.policy.volumes[this.volumeIndexOf(part)]?.avoidsMerges ?? false;
	}

	/** Where a rule moves parts to. Nothing if the policy has no such place. */
	destinationOf({ destination }: TtlDescription): Volume | Disk | undefined {
		if (!destination) return undefined;
		return destination.type === "volume" ? this.policy.volume(destination.name) : this.policy.disk(destination.name);
	}

	#movesOnInsert(place: Volume | Disk): boolean {
		const volume = place instanceof Volume ? place : this.policy.volumes[this.policy.volumeIndexOf(place)];
		return volume?.movesOnInsert ?? false;
	}

	/** Keeps space for a part, if there is a disk with enough of it. */
	tryReserve({ bytes, rules = [], moves, isInsert, preferred, firstVolume }: PlaceRequest): Reservation | undefined {
		const size = Math.max(leastBytes, bytes);
		const rule = moves && chooseTtl(rules, moves, Math.floor(Date.now() / 1000), true);
		if (rule) {
			const place = this.destinationOf(rule);
			const { type, name, ifExists } = rule.destination!;
			if (place && (!isInsert || this.#movesOnInsert(place))) {
				const reservation = place.reserve(size);
				if (reservation) return reservation;
				this.#warn(`Would like to reserve space on ${type} '${name}' by TTL rule but there is not enough space`);
			} else if (!place && !ifExists) {
				this.#warn(`Would like to reserve space on ${type} '${name}' by TTL rule but ${type} was not found`);
			}
		}
		return preferred?.reserve(size) ?? this.policy.reserve(size, firstVolume);
	}

	reserve(request: PlaceRequest): Reservation {
		const reservation = this.tryReserve(request);
		if (reservation) return reservation;
		const size = formatReadableSize(Math.max(leastBytes, request.bytes));
		throw new DbError("NOT_ENOUGH_SPACE", `Cannot reserve ${size}, not enough space`);
	}
}

export const moveRules = ({ ttl }: TableMetadata): readonly TtlDescription[] => ttl?.moves ?? [];
