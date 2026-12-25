import { DbError } from "../../common/errors.ts";
import { defineStream } from "../stream/definition.ts";
import { SchemaHistory } from "../stream/schemas.ts";
import { StreamTable } from "../stream/table.ts";
import { registerTableEngine } from "./registry.ts";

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
	create({ id, args, storage, query, path, columns, context, attach, restore }) {
		const settings = storage?.settings ?? [];
		const isInMemory = settings.some(({ name, value }) => name === "storage_type" && value.type === "string" && value.value === "memory");
		const { files } = context.engine;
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
		return new StreamTable(id, definition, { path, schemas, context, attach, restore });
	},
});
