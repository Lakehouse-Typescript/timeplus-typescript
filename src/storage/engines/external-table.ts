import { DbError } from "../../common/errors.ts";
import { backgroundContext } from "../background-context.ts";
import { TableDescriber } from "../describe.ts";
import { tableSettings } from "../external/settings.ts";
import "../external/clickhouse/table.ts";
import "../external/mongodb/table.ts";
import "../external/mysql/table.ts";
import "../external/postgresql/table.ts";
import "../external/s3/table.ts";
import { externalTableType } from "../external/table.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { registerTableEngine } from "./registry.ts";

/** `SETTINGS type = '…'` says what kind of table it is. The kinds are in the folder `external`, and each has to be imported here. */

registerTableEngine("ExternalTable", {
	features: { settings: true, sortOrder: true, schemaInference: true },
	create(given) {
		const { storage, columns } = given;
		if (!storage?.settings) throw new DbError("BAD_ARGUMENTS", "External table requires correct settings setup");
		const context = backgroundContext(given.context.engine);
		const settings = tableSettings(storage.settings, context, given.context);
		const type = externalTableType(settings.string("type"));
		const { partitionBy } = storage;
		const metadata = {
			...plainMetadata(given),
			...(partitionBy && columns.size > 0 && { partitionKey: new TableDescriber(columns, context).key(partitionBy) }),
		};
		return type.create({ ...given, context, metadata, settings });
	},
});
