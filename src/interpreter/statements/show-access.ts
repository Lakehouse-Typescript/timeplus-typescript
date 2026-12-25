import type { AccessControl } from "../../access/access-control.ts";
import { createStatement, grantStatements } from "../../access/definitions.ts";
import { type Entity, type EntityType, entityTypes, policyName } from "../../access/entities.ts";
import { membersOf, resolveSet } from "../../access/resolve.ts";
import { Block } from "../../common/block.ts";
import type { AccessPlace, ShowAccessEntitiesQuery, ShowCreateAccessEntityQuery, ShowGrantsQuery, Statement } from "../../parser/ast.ts";
import { formatNode, quoteString } from "../../parser/index.ts";
import { types } from "../../types/index.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { accessOf, withDatabase } from "./access.ts";
import { rowsOf, runInstead } from "./common.ts";

/** `SHOW GRANTS`, `SHOW ACCESS`, `SHOW CREATE USER …`, `SHOW USERS …`. */

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** One line for each statement. The column has the name of what was asked for. */
function linesOf(name: string, statements: readonly Statement[]) {
	const texts = statements.map((statement) => formatNode(statement));
	return rowsOf(new Block([{ name, type: types.string, column: types.string.columnOf(texts) }], texts.length));
}

const titleOf = (query: Statement): string => formatNode(query).replace(/^SHOW /, "");

/** The statement that makes an entity, without passwords and their hashes. */
function shownStatement(entity: Entity, { storages }: AccessControl): Statement {
	const statement = createStatement(entity, storages.nameOf);
	if (statement.kind !== "create_user" || !statement.auth) return statement;
	const { password: _, hash: __, ...auth } = statement.auth;
	return { ...statement, auth };
}

const grantsOf = (entities: readonly Entity[], { storages }: AccessControl): Statement[] =>
	entities.flatMap((entity) => (entity.type === "user" || entity.type === "role" ? grantStatements(entity, storages.nameOf) : []));

const byTypeAndName = (a: Entity, b: Entity) => entityTypes.indexOf(a.type) - entityTypes.indexOf(b.type) || compare(a.name, b.name);

registerStatement("show_grants", async (query: ShowGrantsQuery, context) => {
	const control = accessOf(context);
	const { storages } = control;
	const access = control.of(context.session);
	const { user, roles, userId } = access;
	const entities: Entity[] = [];
	for (const id of membersOf(resolveSet(query.for, storages, "both", userId), storages)) {
		const entity = storages.get(id);
		if (!entity) continue;
		// Everybody sees their own rights, and those that come from their roles.
		const need = { rights: entity.type === "user" ? "SHOW USERS" : "SHOW ROLES" };
		if (id !== userId && !user.roles.all.has(id) && !roles.enabled.has(id)) {
			if (!query.for.all) control.check(context, need);
			else if (!control.may(context, need)) continue;
		}
		entities.push(entity);
	}
	return linesOf(titleOf(query), grantsOf(entities.sort(byTypeAndName), control));
});

/** `SHOW ACCESS` */
export function showAccess(context: QueryContext) {
	const control = accessOf(context);
	control.check(context, { rights: "SHOW ACCESS" });
	const entities: Entity[] = entityTypes.flatMap((type) => Array.from(control.storages.entities(type), ([, entity]) => entity));
	entities.sort(byTypeAndName);
	return linesOf("ACCESS", [...entities.map((entity) => shownStatement(entity, control)), ...grantsOf(entities, control)]);
}

const showRights: Readonly<Record<EntityType, string>> = {
	user: "SHOW USERS",
	role: "SHOW ROLES",
	settings_profile: "SHOW SETTINGS PROFILES",
	row_policy: "SHOW ROW POLICIES",
	quota: "SHOW QUOTAS",
};

/** The database and the table of `ON …`, as far as they are named. */
function placeOf(on: AccessPlace | undefined, { currentDatabase }: QueryContext): { database?: string; table?: string } {
	if (!on || on.anyDatabase) return {};
	return { database: on.database ?? currentDatabase, ...(on.table !== undefined && { table: on.table }) };
}

function entitiesToShow(query: ShowCreateAccessEntityQuery, control: AccessControl, context: QueryContext): Entity[] {
	const { storages } = control;
	const { entity: type, names, rowPolicies, current, shortName, on } = query;
	if (current) {
		const access = control.of(context.session);
		return type === "user" ? [access.user] : access.quota ? [access.quota.quota] : [];
	}
	const read = (name: string) => storages.get(storages.idOf(type, name))!;
	if (rowPolicies) return rowPolicies.map((name) => read(policyName(withDatabase(name, context))));
	if (names.length > 0) return names.map(read);
	const { database, table } = placeOf(on, context);
	return Array.from(storages.entities(type), ([, entity]) => entity).filter(
		(entity) =>
			entity.type !== "row_policy" ||
			((shortName === undefined || entity.place.name === shortName) &&
				(database === undefined || entity.place.database === database) &&
				(table === undefined || entity.place.table === table)),
	);
}

registerStatement("show_create_access_entity", async (query, context) => {
	const control = accessOf(context);
	control.check(context, { rights: showRights[query.entity] });
	const entities = entitiesToShow(query, control, context).sort((a, b) => compare(a.name, b.name));
	return linesOf(
		titleOf(query),
		entities.map((entity) => shownStatement(entity, control)),
	);
});

function selectFor({ entity, only, shortName, on }: ShowAccessEntitiesQuery, context: QueryContext): string {
	if (entity === "quota" && only) return "SELECT * from system.quota_usage ORDER BY duration";
	if (entity === "role" && only) return `SELECT * from system.${only}_roles ORDER BY role_name`;
	if (entity !== "row_policy") return `SELECT name from system.${entity}s ORDER BY name`;
	const { database, table } = placeOf(on, context);
	const conditions = Object.entries({ short_name: shortName, database, table }).flatMap(([name, value]) =>
		value === undefined ? [] : `${name} = ${quoteString(value)}`,
	);
	const column = database !== undefined && table !== undefined ? "short_name" : "name";
	const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
	return `SELECT ${column} from system.row_policies${where} ORDER BY ${column}`;
}

registerStatement("show_access_entities", (query, context) => runInstead(selectFor(query, context), context));
