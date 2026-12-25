import { DbError } from "../../common/errors.ts";
import { policyOf, withOwnDisk } from "../mergetree/definition.ts";
import { withFolder } from "../remote-files.ts";
import { defineStream } from "../stream/definition.ts";
import { SchemaHistory } from "../stream/schemas.ts";
import { StreamTable } from "../stream/table.ts";
import { type EngineArguments, registerTableEngine } from "./registry.ts";

function makeTable(given: EngineArguments): StreamTable | Promise<StreamTable> {
	const { id, args, storage, query, path, columns, context, attach, restore } = given;
	const { files, disks } = context.engine;
	const { streamPolicy } = disks;
	if (streamPolicy && !attach && !storage!.settings?.some(({ name }) => name === "storage_policy" || name === "disk")) {
		disks.policy(streamPolicy);
		storage!.settings = [...(storage!.settings ?? []), { name: "storage_policy", value: { type: "string", value: streamPolicy } }];
	}
	const settings = storage!.settings ?? [];
	const isInMemory = settings.some(({ name, value }) => name === "storage_type" && value.type === "string" && value.value === "memory");
	const schemas = new SchemaHistory(
		isInMemory ? undefined : files,
		path,
		columns.physical.map(({ name, type }) => ({ name, type })),
	);
	const definition = defineStream({
		args,
		storage: storage!,
		definition: query.columns,
		columns,
		comment: query.comment ?? "",
		attach,
		context,
		version: schemas.version,
	});
	const log = definition.settings.string("logstore");
	if (log !== "" && log !== "nativelog") throw new DbError("NOT_IMPLEMENTED", `Logstore type ${log} is not supported`);
	return withFolder(
		policyOf(definition.settings, disks).disks,
		path,
		() => new StreamTable(id, definition, { path, schemas, context, attach, restore }),
	);
}

registerTableEngine("Stream", {
	features: {
		settings: true,
		skippingIndices: true,
		projections: true,
		sortOrder: true,
		ttl: true,
		replication: true,
		deduplication: true,
		parallelInsert: true,
		schemaInference: true,
	},
	create: (given) => withOwnDisk(given.storage?.settings, given.context.engine.disks, () => makeTable(given)),
});
