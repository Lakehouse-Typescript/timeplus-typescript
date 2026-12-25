import { checkDefinition } from "../mergetree/check-definition.ts";
import { defineMergeTree, mergeTreeEngines, policyOf, withOwnDisk } from "../mergetree/definition.ts";
import { poolTasks } from "../mergetree/maintenance.ts";
import { MergeTreeTable } from "../mergetree/table.ts";
import { type EngineArguments, registerTableEngine } from "./registry.ts";

function makeTable({ id, engine, args, storage, query, path, columns, context, attach, restore }: EngineArguments): MergeTreeTable {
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
	checkDefinition(metadata, settings, rules, { attach, policy: policyOf(settings, context.engine.disks) });
	return new MergeTreeTable(id, definition, { engine, path, context, attach, restore });
}

for (const name of Object.keys(mergeTreeEngines)) {
	registerTableEngine(name, {
		features: { settings: true, skippingIndices: true, projections: true, sortOrder: true, ttl: true, parallelInsert: true },
		create: (given) => withOwnDisk(given.storage?.settings, given.context.engine.disks, () => makeTable(given)),
	});
}
