import type { Disk } from "../disks/disk.ts";
import type { StoragePolicy, Volume } from "../disks/policy.ts";
import { tablesOfPolicy } from "../disks/users.ts";
import { type DetachedPart, parseDetachedName } from "../mergetree/part-name.ts";
import type { MergeTreeTable } from "../mergetree/table.ts";
import { mergeTrees } from "./catalog-items.ts";
import { defineTable } from "./system-table.ts";

/** Where data is kept: the disks, the policies that say which tables use them, and the parts that were put aside. */

interface VolumeItem {
	readonly policy: StoragePolicy;
	readonly volume: Volume;
	readonly index: number;
}

interface DetachedItem {
	readonly table: MergeTreeTable;
	readonly part: DetachedPart;
	readonly disk: Disk;
}

export const diskTables = [
	defineTable<Disk>({
		name: "disks",
		columns: {
			name: ["string", ({ name }) => name],
			path: ["string", ({ path }) => path],
			free_space: ["uint64", (disk) => disk.free],
			total_space: ["uint64", (disk) => disk.total],
			keep_free_space: ["uint64", (disk) => disk.keepFree],
			type: ["string", ({ kind }) => kind.type],
			object_storage_type: ["string", ({ kind }) => kind.storage ?? "None"],
			metadata_type: ["string", ({ kind }) => kind.metadata ?? "None"],
			is_encrypted: ["uint8", ({ kind }) => kind.encrypted],
			is_read_only: ["uint8", ({ kind }) => kind.readOnly],
			is_write_once: ["uint8", ({ kind }) => kind.writeOnce],
			is_remote: ["uint8", ({ kind }) => kind.remote],
			is_broken: ["uint8"],
			cache_path: ["string", ({ kind }) => kind.cache],
			used_by: ["string", (disk, { engine }) => engine.disks.policiesOf(disk).join(", ")],
		},
		items: ({ engine }) => engine.disks.all,
	}),
	defineTable<VolumeItem>({
		name: "storage_policies",
		columns: {
			policy_name: ["string", ({ policy }) => policy.name],
			volume_name: ["string", ({ volume }) => volume.name],
			volume_priority: ["uint64", ({ index }) => index + 1],
			disks: ["array(string)", ({ volume }) => volume.disks.map(({ name }) => name)],
			volume_type: ["string", ({ volume }) => volume.type],
			max_data_part_size: ["uint64", ({ volume }) => volume.maxPartSize],
			move_factor: ["float32", ({ policy }) => policy.moveFactor],
			prefer_not_to_merge: ["uint8", ({ volume }) => volume.avoidsMerges],
			used_by: ["string", ({ policy }, { catalog }) => tablesOfPolicy(catalog, policy.name).join(", ")],
		},
		items: ({ engine }) =>
			engine.disks.policies.flatMap((policy) => policy.volumes.map((volume, index): VolumeItem => ({ policy, volume, index }))),
	}),
	defineTable<DetachedItem>({
		name: "detached_parts",
		columns: {
			database: ["string", ({ table }) => table.id.database],
			table: ["string", ({ table }) => table.id.name],
			partition_id: ["nullable(string)", ({ part }) => part.name?.partition ?? null],
			name: ["string", ({ part }) => part.folder],
			disk: ["string", ({ disk }) => disk.name],
			reason: ["nullable(string)", ({ part }) => (part.name ? part.reason : null)],
			min_block_number: ["nullable(int64)", ({ part }) => part.name?.minBlock ?? null],
			max_block_number: ["nullable(int64)", ({ part }) => part.name?.maxBlock ?? null],
			level: ["nullable(uint32)", ({ part }) => part.name?.level ?? null],
		},
		filterBy: ["database", "table"],
		*items(context) {
			for (const table of mergeTrees(context)) {
				for (const { disk, name } of table.store.detachedFolders()) yield { table, disk, part: parseDetachedName(name) };
			}
		},
	}),
];
