import type { QueryContext } from "../../interpreter/context.ts";
import { type DetachedPart, parseDetachedName } from "../mergetree/part-name.ts";
import { DETACHED } from "../mergetree/part-store.ts";
import type { MergeTreeTable } from "../mergetree/table.ts";
import { nameOf } from "../table.ts";
import { allTables, fullPath, mergeTrees } from "./catalog-items.ts";
import { defineTable } from "./system-table.ts";

/** Where data is kept: one disk and one policy with the name `default`, and the parts that were put aside. */

/** Tables that keep data on the disk. */
function usedBy(context: QueryContext): string {
	const names: string[] = [];
	for (const table of allTables(context)) if (table.dataPath !== undefined) names.push(nameOf(table.id));
	return names.join(", ");
}

interface DetachedItem {
	readonly table: MergeTreeTable;
	readonly part: DetachedPart;
}

export const diskTables = [
	defineTable<string>({
		name: "disks",
		columns: {
			name: ["string", (name) => name],
			path: ["string", (_, context) => fullPath(context.engine.files, "")],
			free_space: ["uint64", (_, context) => context.engine.files.free()],
			total_space: ["uint64", (_, context) => context.engine.files.capacity()],
			keep_free_space: ["uint64"],
			type: ["string", (_, context) => (context.engine.files.root === undefined ? "Memory" : "Local")],
			object_storage_type: ["string", () => "None"],
			metadata_type: ["string", () => "None"],
			is_encrypted: ["uint8"],
			is_read_only: ["uint8"],
			is_write_once: ["uint8"],
			is_remote: ["uint8"],
			is_broken: ["uint8"],
			cache_path: ["string"],
			used_by: ["string", () => "default"],
		},
		items: () => ["default"],
	}),
	defineTable<string>({
		name: "storage_policies",
		columns: {
			policy_name: ["string", (name) => name],
			volume_name: ["string", (name) => name],
			volume_priority: ["uint64", () => 1],
			disks: ["array(string)", (name) => [name]],
			volume_type: ["string", () => "JBOD"],
			max_data_part_size: ["uint64"],
			move_factor: ["float32"],
			prefer_not_to_merge: ["uint8"],
			used_by: ["string", (_, context) => usedBy(context)],
		},
		items: () => ["default"],
	}),
	defineTable<DetachedItem>({
		name: "detached_parts",
		columns: {
			database: ["string", ({ table }) => table.id.database],
			table: ["string", ({ table }) => table.id.name],
			partition_id: ["nullable(string)", ({ part }) => part.name?.partition ?? null],
			name: ["string", ({ part }) => part.folder],
			disk: ["string", () => "default"],
			reason: ["nullable(string)", ({ part }) => (part.name ? part.reason : null)],
			min_block_number: ["nullable(int64)", ({ part }) => part.name?.minBlock ?? null],
			max_block_number: ["nullable(int64)", ({ part }) => part.name?.maxBlock ?? null],
			level: ["nullable(uint32)", ({ part }) => part.name?.level ?? null],
		},
		filterBy: ["database", "table"],
		*items(context) {
			for (const table of mergeTrees(context)) {
				for (const folder of table.store.files.list(`${table.store.folder}/${DETACHED}`)) {
					yield { table, part: parseDetachedName(folder) };
				}
			}
		},
	}),
];
