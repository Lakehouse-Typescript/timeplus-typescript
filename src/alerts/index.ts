import { DbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { addDefaultDatabase } from "../interpreter/default-database.ts";
import { registerStatement } from "../interpreter/execute.ts";
import { applyWithSubquery } from "../interpreter/rewrite/with.ts";
import { nothing } from "../interpreter/statements/common.ts";
import { registerDrop } from "../interpreter/statements/drop-object.ts";
import { registerStoredObjects } from "../interpreter/stored-objects.ts";
import type { CreateAlertQuery } from "../parser/ast.ts";
import type { DefinitionHistory } from "../storage/definition-history.ts";
import { historyOf } from "../storage/definition-store.ts";
import { definitionOf } from "./definition.ts";
import { interpretAlert, sourceOf } from "./query.ts";

/** Statements about alerts: queries that call a function when they find something. */

function checkUnits({ batch, limit }: CreateAlertQuery): void {
	const isLong = (unit: string, most: "hour" | "week"): boolean =>
		(most === "hour" ? ["day", "week", "month", "quarter", "year"] : ["month", "quarter", "year"]).includes(unit);
	const fail = (most: string): never => {
		throw new DbError("BAD_ARGUMENTS", `Time unit of batch timeout cannot be bigger than ${most}`);
	};
	if (batch && isLong(batch.timeout.unit, "hour")) fail("HOUR");
	if (limit && isLong(limit.interval.unit, "week")) fail("WEEK");
}

function checkFunction(name: string, { engine: { userFunctions } }: QueryContext): void {
	const definition = userFunctions.get(name);
	if (!definition) throw new DbError("UNKNOWN_FUNCTION", `UDF ${name} was not found`);
	const { language } = definition;
	// Functions in JavaScript stand in for those in Python where there is none.
	if (language === "python" || (language === "javascript" && !userFunctions.code.isAvailable("python"))) return;
	throw new DbError("BAD_ARGUMENTS", `ALERT can only call Python UDF, but ${name} is a ${language} function`);
}

/** The database of an alert, which has to be one that can keep streams. */
function databaseOf(given: string | undefined, { catalog, currentDatabase }: QueryContext): string {
	const name = given ?? currentDatabase;
	const database = catalog.database(name);
	if (!database) throw new DbError("UNKNOWN_DATABASE", `Database ${name} does not exist`);
	return name;
}

registerStatement("create_alert", async (query, context) => {
	const { name, functionName, orReplace, ifNotExists, select } = query;
	const { alerts, catalog } = context.engine;
	checkUnits(query);
	checkFunction(functionName, context);
	const database = databaseOf(query.database, context);
	const { changes, engine } = catalog.getDatabase(database);
	if (!changes || engine === "Lazy") throw new DbError("UNSUPPORTED", `Cannot create alerts in database ${database}`);
	if (alerts.find({ database, name })) {
		if (ifNotExists) return nothing;
		if (!orReplace) throw new DbError("RESOURCE_ALREADY_EXISTS", `Alert ${name} already exists in ${database}`);
	}
	applyWithSubquery(select);
	const qualified = addDefaultDatabase(select, database, context);
	sourceOf(qualified);
	await interpretAlert(qualified, context.child());
	await alerts.put({ database, name }, definitionOf({ ...query, database, select: qualified }), context.currentUser);
	return nothing;
});

registerDrop("alert", async ({ database: given, name, ifExists }, context) => {
	const database = databaseOf(given, context);
	const { alerts } = context.engine;
	const alert = alerts.find({ database, name });
	if (alert) await alerts.remove(alert);
	else if (!ifExists) throw new DbError("RESOURCE_NOT_FOUND", `Alert ${name} was not found in database ${database}`);
});

/** Proton leaves out who made the first version of an alert. */
function withoutMaker({ versions, ...rest }: DefinitionHistory): DefinitionHistory {
	return { ...rest, versions: versions.map((version) => (version.version === 1 ? { ...version, modifiedBy: "" } : version)) };
}

registerStoredObjects("alert", ({ engine }) =>
	engine.alerts.all.map((alert) => ({
		name: alert.name,
		database: alert.database,
		type: alert.uuid,
		history: withoutMaker(historyOf(alert, ({ sql }) => sql)),
	})),
);
