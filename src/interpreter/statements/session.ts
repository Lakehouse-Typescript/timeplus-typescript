import { registerStatement } from "../execute.ts";
import { settingText } from "../setting-changes.ts";
import { nothing } from "./common.ts";

/** Statements that change what later ones of the same client do. */

registerStatement("use", async ({ database }, { catalog, session }) => {
	catalog.getDatabase(database);
	session.currentDatabase = database;
	return nothing;
});

registerStatement("set", async ({ changes, parameters = [] }, { session }) => {
	// All or nothing: a wrong value in the middle must not leave the first ones changed.
	const settings = session.settings.clone();
	for (const { name, value, isDefault } of changes) {
		if (isDefault) settings.reset(name);
		else settings.set(name, settingText(value));
	}
	session.settings = settings;
	for (const { name, value } of parameters) session.parameters.set(name, value);
	return nothing;
});
