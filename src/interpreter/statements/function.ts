import { configOf } from "../../udf/config.ts";
import { registerStatement } from "../execute.ts";
import { registerStoredObjects } from "../stored-objects.ts";
import { nothing } from "./common.ts";
import { registerDrop } from "./drop-object.ts";

registerStatement("create_function", async (query, context) => {
	const { name, orReplace = false, ifNotExists = false } = query;
	const options = { replace: orReplace, unlessExists: ifNotExists };
	const config = configOf(query, context.settings.bool("numpy_optimize_enable"));
	await context.engine.userFunctions.create(name, config, context, options);
	return nothing;
});

registerDrop("function", async ({ name, ifExists = false }, { engine, settings }) => {
	try {
		engine.userFunctions.remove(name, { ifExists });
	} catch (error) {
		if (!settings.bool("force")) throw error;
	}
});

registerStoredObjects("function", ({ engine }) => engine.userFunctions.storedObjects);
