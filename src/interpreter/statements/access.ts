import type { AccessControl } from "../../access/access-control.ts";
import {
	changeProfile,
	changeQuota,
	changeRole,
	changeRowPolicy,
	changeUser,
	type ResolvedParts,
	withDefaultRoles,
} from "../../access/definitions.ts";
import {
	type Entity,
	type EntityType,
	newProfile,
	newQuota,
	newRole,
	newRowPolicy,
	newUser,
	policyName,
	type Quota,
	type Role,
	type RowPolicy,
	type SettingsProfile,
	type User,
} from "../../access/entities.ts";
import { grant } from "../../access/granting.ts";
import { membersOf, resolveSet, resolveSettings } from "../../access/resolve.ts";
import { ProfileRules } from "../../access/setting-limits.ts";
import { DbError } from "../../common/errors.ts";
import { userNameText } from "../../parser/access.ts";
import { addHostPattern, noHosts } from "../../parser/access-hosts.ts";
import type { CreateUserQuery, RolesOrUsers, RowPolicyName, SetRoleQuery, SettingsProfileElement } from "../../parser/ast.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { nothing } from "./common.ts";

/** `CREATE`, `ALTER` and `DROP` of users, roles, quotas, row policies and settings profiles, `GRANT`, `REVOKE` and `SET ROLE`. */

/** What the engine knows about users; throws if it has none. */
export function accessOf({ engine: { access } }: QueryContext): AccessControl {
	if (access) return access;
	throw new DbError("ACCESS_STORAGE_FOR_INSERTION_NOT_FOUND", "This engine has no users, everybody may do everything");
}

interface Head {
	readonly alter?: boolean;
	readonly ifExists?: boolean;
	readonly ifNotExists?: boolean;
	readonly orReplace?: boolean;
}

/** Changes the entities with these names, or makes them out of new ones. Gives the ids of new ones. */
function change<T extends Entity>(
	{ alter, ifExists, ifNotExists, orReplace }: Head,
	names: readonly string[],
	{ storages }: AccessControl,
	type: T["type"],
	make: (index: number) => T,
	apply: (entity: T, index?: number) => T,
): string[] {
	if (!alter) {
		const entities = names.map((_, i) => apply(make(i), i));
		return storages.insert(entities, ifNotExists ? "keep" : orReplace ? "replace" : "fail");
	}
	const ids = ifExists ? names.flatMap((name) => storages.find(type, name) ?? []) : names.map((name) => storages.idOf(type, name));
	storages.update(ids, (entity) => apply(entity as T), ifExists);
	return [];
}

/** The settings of a statement; throws if the user could not have them. */
function settingsOf(elements: readonly SettingsProfileElement[] | undefined, control: AccessControl, { settings }: QueryContext) {
	if (!elements) return {};
	const resolved = resolveSettings(elements, control.storages, control.settingOptions);
	if (settings.rules instanceof ProfileRules) settings.rules.checkElements(settings, resolved);
	return { settings: resolved };
}

const setTo = (roles: RolesOrUsers | undefined, control: AccessControl, { session }: QueryContext) =>
	roles && { to: resolveSet(roles, control.storages, "both", control.of(session).userId) };

const allow = (control: AccessControl, context: QueryContext, { alter }: Head, what: string) =>
	control.check(context, { rights: `${alter ? "ALTER" : "CREATE"} ${what}` });

function checkAuthentication({ auth, alter }: CreateUserQuery, { allowsNoPassword, allowsPlainPassword }: AccessControl): void {
	if (!auth && alter) return;
	const type = auth?.type ?? "no_password";
	if (type === "no_password" ? allowsNoPassword : type !== "plaintext_password" || allowsPlainPassword) return;
	const reason = `check the setting allow_${type} in the server configuration`;
	throw new DbError("BAD_ARGUMENTS", `Authentication type ${type} is not allowed, ${reason}`);
}

registerStatement("create_user", async (query, context) => {
	const control = accessOf(context);
	const { storages } = control;
	allow(control, context, query, "USER");
	const defaultRoles = query.defaultRoles && resolveSet(query.defaultRoles, storages, "roles");
	if (defaultRoles && !query.alter && !defaultRoles.all) {
		for (const role of defaultRoles.ids) control.checkAdminOption(context, [role]);
	}
	const parts: ResolvedParts = { defaultRoles, ...settingsOf(query.settings, control, context) };
	const grantees = () => query.grantees && { grantees: resolveSet(query.grantees, storages) };
	const names = query.names.map(userNameText);
	const ownParts = query.alter ? { ...parts, ...grantees() } : parts;
	const ids = change<User>(
		query,
		names,
		control,
		"user",
		(i) => newUser(names[i]!),
		(user, i) => {
			checkAuthentication(query, control);
			const host = i === undefined ? undefined : query.names[i]!.host;
			const hosts = host === undefined ? undefined : noHosts();
			if (hosts) addHostPattern(hosts, host!);
			return changeUser(user, hosts ? { ...query, hosts } : query, ownParts);
		},
	);
	// The new users themselves can be among the grantees.
	if (!query.alter && query.grantees) storages.update(ids, (user) => ({ ...(user as User), ...grantees() }));
	return nothing;
});

registerStatement("create_role", async (query, context) => {
	const control = accessOf(context);
	const { names } = query;
	allow(control, context, query, "ROLE");
	const parts = settingsOf(query.settings, control, context);
	change<Role>(
		query,
		names,
		control,
		"role",
		(i) => newRole(names[i]!),
		(role) => changeRole(role, query, parts),
	);
	return nothing;
});

registerStatement("create_settings_profile", async (query, context) => {
	const control = accessOf(context);
	const { names } = query;
	allow(control, context, query, "SETTINGS PROFILE");
	const parts = { ...settingsOf(query.settings, control, context), ...setTo(query.roles, control, context) };
	change<SettingsProfile>(
		query,
		names,
		control,
		"settings_profile",
		(i) => newProfile(names[i]!),
		(profile) => changeProfile(profile, query, parts),
	);
	return nothing;
});

registerStatement("create_quota", async (query, context) => {
	const control = accessOf(context);
	const { names } = query;
	allow(control, context, query, "QUOTA");
	const parts = setTo(query.roles, control, context) ?? {};
	change<Quota>(
		query,
		names,
		control,
		"quota",
		(i) => newQuota(names[i]!),
		(quota) => changeQuota(quota, query, parts),
	);
	return nothing;
});

/** Policies of a table in the current database do not name it. */
export const withDatabase = ({ name, database, table }: RowPolicyName, { currentDatabase }: QueryContext): Required<RowPolicyName> => ({
	name,
	database: database ?? currentDatabase,
	table,
});

registerStatement("create_row_policy", async (query, context) => {
	const control = accessOf(context);
	allow(control, context, query, "ROW POLICY");
	const parts = setTo(query.roles, control, context) ?? {};
	const places = query.names.map((name) => withDatabase(name, context));
	change<RowPolicy>(
		query,
		places.map(policyName),
		control,
		"row_policy",
		(i) => newRowPolicy(places[i]!),
		(policy) => changeRowPolicy(policy, query, parts),
	);
	return nothing;
});

const typeNames: Readonly<Record<EntityType, string>> = {
	user: "USER",
	role: "ROLE",
	settings_profile: "SETTINGS PROFILE",
	row_policy: "ROW POLICY",
	quota: "QUOTA",
};

registerStatement("drop_access_entity", async ({ entity: type, names, rowPolicies, ifExists }, context) => {
	const control = accessOf(context);
	const { storages } = control;
	control.check(context, { rights: `DROP ${typeNames[type]}` });
	const all = rowPolicies ? rowPolicies.map((name) => policyName(withDatabase(name, context))) : names;
	const ids = ifExists ? all.flatMap((name) => storages.find(type, name) ?? []) : all.map((name) => storages.idOf(type, name));
	storages.remove(ids, ifExists);
	return nothing;
});

for (const kind of ["grant", "revoke"] as const) {
	registerStatement(kind, async (query, context) => {
		grant(query, accessOf(context), context);
		return nothing;
	});
}

function setDefaultRoles({ roles, to }: SetRoleQuery, control: AccessControl, context: QueryContext): void {
	const { storages } = control;
	control.check(context, { rights: "ALTER USER" });
	const users = membersOf(resolveSet(to!, storages, "users", control.of(context.session).userId), storages);
	const defaultRoles = resolveSet(roles!, storages, "roles");
	const ids = users.filter((id) => storages.read("user", id));
	storages.update(ids, (user) => withDefaultRoles(user as User, defaultRoles));
}

registerStatement("set_role", async (query, context) => {
	const control = accessOf(context);
	const { session } = context;
	if (query.type === "set_default_role") setDefaultRoles(query, control, context);
	else {
		session.checkKept();
		const access = control.of(session);
		const roles = query.type === "set_role" ? resolveSet(query.roles!, control.storages, "roles") : undefined;
		access.setRoles(roles && access.grantedAmong(roles));
	}
	return nothing;
});
