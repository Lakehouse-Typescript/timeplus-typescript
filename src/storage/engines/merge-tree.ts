import { checkDefinition } from "../mergetree/check-definition.ts";
import { defineMergeTree, mergeTreeEngines, policyOf, withOwnDisk } from "../mergetree/definition.ts";
import { poolTasks } from "../mergetree/pool.ts";
import { MergeTreeTable } from "../mergetree/table.ts";
import { withFolder } from "../remote-files.ts";
import { type EngineArguments, registerTableEngine } from "./registry.ts";

function makeTable(given: EngineArguments): MergeTreeTable | Promise<MergeTreeTable> {
	const { id, engine, args, storage, query, path, columns, context, attach, restore } = given;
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
	settings.check(poolTasks(context.engine));
	const policy = policyOf(settings, context.engine.disks);
	checkDefinition(metadata, settings, rules, { attach, policy });
	return withFolder(policy.disks, path, () => new MergeTreeTable(id, definition, { engine, path, context, attach, restore }));
}

for (const name of Object.keys(mergeTreeEngines)) {
	registerTableEngine(name, {
		features: { settings: true, skippingIndices: true, projections: true, sortOrder: true, ttl: true, parallelInsert: true },
		create: (given) => withOwnDisk(given.storage?.settings, given.context.engine.disks, () => makeTable(given)),
	});
}
