import { DbError } from "../../common/errors.ts";
import { registerStatement } from "../execute.ts";
import { changeSettings } from "../setting-changes.ts";
import { nothing } from "./common.ts";

/** Statements that change what later ones of the same client do. */

registerStatement("use", async ({ database }, { catalog, session }) => {
	session.checkKept();
	catalog.getDatabase(database);
	session.currentDatabase = database;
	return nothing;
});

registerStatement("set", async ({ changes, parameters = [] }, { session }) => {
	// All or nothing: a wrong value in the middle must not leave the first ones changed.
	const settings = session.settings.clone();
	changeSettings(settings, changes);
	session.checkKept();
	session.settings = settings;
	for (const { name, value } of parameters) session.parameters.set(name, value);
	return nothing;
});

/** There are no transactions, as in Proton without the experimental ones, so that none can be going on. */
registerStatement("transaction", async ({ action }, { session }) => {
	if (session.isPassing) throw new DbError("INVALID_TRANSACTION", "Transaction Control Language queries are allowed only inside session");
	if (action === "begin") throw new DbError("NOT_IMPLEMENTED", "Transactions are not supported");
	throw new DbError("INVALID_TRANSACTION", "There is no current transaction");
});
