import { FormatSchemas } from "../../storage/format-schemas.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { registerStoredObjects } from "../stored-objects.ts";
import { nothing } from "./common.ts";
import { registerDrop } from "./drop-object.ts";

const schemasOf = ({ engine }: QueryContext): FormatSchemas =>
	new FormatSchemas(engine.files, engine.schemaFiles, engine.settings.services!);

registerStatement("create_format_schema", async (query, context) => {
	schemasOf(context).create({ ...query, user: context.currentUser });
	return nothing;
});

registerDrop("format_schema", async ({ name, schemaType = "", ifExists = false }, context) => {
	schemasOf(context).remove(name, schemaType, ifExists);
});

registerStoredObjects("format_schema", (context) => schemasOf(context).storedObjects);
