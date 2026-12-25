import { checkDefinition } from "../mergetree/check-definition.ts";
import { defineMergeTree, mergeTreeEngines } from "../mergetree/definition.ts";
import { poolTasks } from "../mergetree/maintenance.ts";
import { MergeTreeTable } from "../mergetree/table.ts";
import { registerTableEngine } from "./registry.ts";

for (const name of Object.keys(mergeTreeEngines)) {
	registerTableEngine(name, {
		features: { settings: true, skippingIndices: true, projections: true, sortOrder: true, ttl: true, parallelInsert: true },
		create({ id, engine, args, storage, query, path, columns, context, attach, restore }) {
			const definition = defineMergeTree({
				engine,
				args,
				storage: storage!,
				definition: query.columns,
				columns,
				comment: query.comment ?? "",
				attach,
				context,
			});
			const { metadata, settings, rules } = definition;
			settings.check(poolTasks);
			checkDefinition(metadata, settings, rules, attach);
			return new MergeTreeTable(id, definition, { engine, path, context, attach, restore });
		},
	});
}
