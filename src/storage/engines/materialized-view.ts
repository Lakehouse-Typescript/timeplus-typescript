import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { describeQuery } from "../../interpreter/query.ts";
import { call, identifier } from "../../interpreter/tree.ts";
import type { SelectUnion, StorageDefinition } from "../../parser/ast.ts";
import { cloneNode, formatNode } from "../../parser/index.ts";
import { checkTarget, MaterializedViewTable } from "../matview/table.ts";
import { defineStream } from "../stream/definition.ts";
import { SchemaHistory } from "../stream/schemas.ts";
import { StreamTable } from "../stream/table.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { type EngineArguments, registerTableEngine } from "./registry.ts";
import { viewQuery } from "./view.ts";

/** The stream that keeps the rows of a view without `INTO`. It is not in the catalog, and has the uuid and the folder of the view. */
function makeInner({ id, query, path, columns, context, attach, restore }: EngineArguments): StreamTable {
	const { storageSettings, innerTtl } = query;
	const shards = storageSettings?.find(({ name }) => name === "shards")?.value ?? { type: "uint64", value: 1n };
	const storage: StorageDefinition = {
		kind: "storage",
		orderBy: call("to_start_of_hour", identifier("_tp_time")),
		partitionBy: call("to_YYYYMM", identifier("_tp_time")),
		...(storageSettings && { settings: storageSettings }),
		...(innerTtl && { ttl: innerTtl }),
	};
	const header = columns.physical.map(({ name, type }) => ({ name, type }));
	const schemas = new SchemaHistory(context.engine.files, path, header);
	const definition = defineStream({
		args: [{ kind: "literal", value: shards }, call("rand")],
		storage,
		definition: query.columns,
		columns,
		comment: query.comment ?? "",
		attach,
		context,
		version: schemas.version,
	});
	// The settings that were left out are shown too, but only next to others.
	if (storageSettings && storage.settings) query.storageSettings = storage.settings;
	return new StreamTable(id, definition, { path, schemas, context, attach, restore });
}

async function checkStreaming(select: SelectUnion, context: QueryContext): Promise<void> {
	const { facts } = await describeQuery(cloneNode(select), formatNode(select), context);
	if (!facts.streaming) throw new DbError("INCORRECT_QUERY", "Materialized view doesn't support historical select query");
}

registerTableEngine("MaterializedView", {
	features: { settings: true, ttl: true },
	async create(args) {
		const { id, query, context, attach } = args;
		const select = viewQuery(query.select!, id, "MaterializedView", context);
		if (!attach) await checkStreaming(select, context);
		if (query.to) {
			const target = { database: query.to.database!, name: query.to.table };
			if (!attach) checkTarget(id, target, context);
			return new MaterializedViewTable(id, { ...plainMetadata(args), version: 1, select }, { context, attach, target });
		}
		const target = makeInner(args);
		return new MaterializedViewTable(id, { ...target.metadata, select }, { context, attach, target });
	},
});
