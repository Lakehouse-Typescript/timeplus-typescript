import { DbError } from "../common/errors.ts";
import { addHosts, noHosts } from "../parser/access-hosts.ts";
import type {
	AllowedHosts,
	CreateQuotaQuery,
	CreateRoleQuery,
	CreateRowPolicyQuery,
	CreateSettingsProfileQuery,
	CreateUserQuery,
	Expression,
	GrantQuery,
	QuotaLimits,
	RolesOrUsers,
	SettingsProfileElement,
	Statement,
} from "../parser/ast.ts";
import { formatNode, parseExpression } from "../parser/index.ts";
import {
	type Entity,
	type EntitySet,
	everybody,
	grantRole,
	policyName,
	type Quota,
	type Role,
	type RowPolicy,
	type SettingsElement,
	type SettingsProfile,
	type User,
} from "./entities.ts";
import { belongTogether } from "./rights.ts";
import { settingLiteral } from "./setting-limits.ts";

/** Turns entities into the statements that make them, and changes entities as statements say. */

/** The name of an entity by its id; `undefined` if it is gone. */
export type NameOf = (id: string) => string | undefined;

export function writeSet({ all, ids, exceptIds }: EntitySet, nameOf: NameOf): RolesOrUsers {
	const names = (ids: ReadonlySet<string>) => [...ids].flatMap((id) => nameOf(id) ?? []).sort();
	return { ...(all && { all }), names: all ? [] : names(ids), exceptNames: names(exceptIds) };
}

function writeSettings(elements: readonly SettingsElement[], nameOf: NameOf, inherit = false): { settings?: SettingsProfileElement[] } {
	if (elements.length === 0) return {};
	const settings = elements.map(({ parent, setting, value, min, max, writability }): SettingsProfileElement => {
		if (parent !== undefined) {
			const parentProfile = nameOf(parent);
			// Proton leaves two quotes in the place of a profile that is gone.
			return parentProfile === undefined ? { setting: "" } : { parentProfile, inherit };
		}
		const literal = (text: string) => settingLiteral(setting!, text);
		return {
			setting: setting!,
			...(value !== undefined && { value: literal(value) }),
			...(min !== undefined && { min: literal(min) }),
			...(max !== undefined && { max: literal(max) }),
			...(writability && { writability }),
		};
	});
	return { settings };
}

const isEverybody = ({ all, exceptIds }: EntitySet) => all && exceptIds.size === 0;
const isNobody = ({ all, ids }: EntitySet) => !all && ids.size === 0;
const toRoles = (set: EntitySet, nameOf: NameOf) => (isNobody(set) ? {} : { roles: writeSet(set, nameOf) });

const isAnyHost = (hosts: AllowedHosts): boolean =>
	hosts.any === true &&
	!hosts.local &&
	[hosts.addresses, hosts.subnets, hosts.names, hosts.regexps, hosts.likePatterns].every((list) => list.length === 0);

/** The statement that makes an entity. Rights and roles are not in it, see {@link grantStatements}. */
export function createStatement(entity: Entity, nameOf: NameOf): Statement {
	switch (entity.type) {
		case "user":
			return {
				kind: "create_user",
				names: [{ name: entity.name }],
				...(entity.auth.type !== "no_password" && { auth: entity.auth }),
				...(!isAnyHost(entity.hosts) && { hosts: entity.hosts }),
				...(entity.defaultDatabase !== "" && { defaultDatabase: entity.defaultDatabase }),
				...(!isEverybody(entity.defaultRoles) && { defaultRoles: writeSet(entity.defaultRoles, nameOf) }),
				...writeSettings(entity.settings, nameOf),
				...(!isEverybody(entity.grantees) && { grantees: { ...writeSet(entity.grantees, nameOf), any: true } }),
			};
		case "role":
			return { kind: "create_role", names: [entity.name], ...writeSettings(entity.settings, nameOf) };
		case "settings_profile":
			return {
				kind: "create_settings_profile",
				names: [entity.name],
				...writeSettings(entity.settings, nameOf, true),
				...toRoles(entity.to, nameOf),
			};
		case "row_policy":
			return {
				kind: "create_row_policy",
				names: [entity.place],
				...(entity.restrictive && { restrictive: true }),
				filters: entity.filter === "" ? [] : [parseExpression(entity.filter)],
				...toRoles(entity.to, nameOf),
			};
		case "quota":
			return {
				kind: "create_quota",
				names: [entity.name],
				...(entity.keyType !== "none" && { keyType: entity.keyType }),
				limits: [...entity.limits],
				...toRoles(entity.to, nameOf),
			};
	}
}

/** The statements that give a user or a role its rights and roles. */
export function grantStatements({ name, rights, roles }: User | Role, nameOf: NameOf): GrantQuery[] {
	const grantees: RolesOrUsers = { names: [name], exceptNames: [] };
	const statements: GrantQuery[] = [];
	const elements = rights.elements();
	elements.forEach((element, i) => {
		const { flags, database, table, columns, grantOption, isRevoke } = element;
		if (i === 0 || !belongTogether(element, elements[i - 1]!)) {
			statements.push({ kind: isRevoke ? "revoke" : "grant", ...(grantOption && { grantOption }), rights: [], grantees });
		}
		statements.at(-1)!.rights.push({
			flags,
			...(database === undefined ? { anyDatabase: true } : { database }),
			...(table !== undefined && { table }),
			...(columns && { columns: [...columns] }),
		});
	});
	const { all, withAdminOption } = roles;
	for (const adminOption of [false, true]) {
		const ids = [...all].filter((id) => withAdminOption.has(id) === adminOption);
		if (ids.length === 0) continue;
		const granted = writeSet({ ...everybody, all: false, ids: new Set(ids) }, nameOf);
		statements.push({ kind: "grant", ...(adminOption && { adminOption }), rights: [], roles: granted, grantees });
	}
	return statements;
}

/** What a statement says about others, once their names are ids. */
export interface ResolvedParts {
	readonly settings?: readonly SettingsElement[] | undefined;
	readonly defaultRoles?: EntitySet | undefined;
	readonly grantees?: EntitySet | undefined;
	readonly to?: EntitySet | undefined;
}

export function withDefaultRoles(user: User, defaultRoles: EntitySet): User {
	if (!defaultRoles.all && [...defaultRoles.ids].some((id) => !user.roles.all.has(id))) {
		throw new DbError("SET_NON_GRANTED_ROLE", "Role should be granted to set default");
	}
	return { ...user, defaultRoles };
}

function changeHosts(hosts: AllowedHosts, { hosts: all, dropHosts, addHosts: more }: CreateUserQuery): AllowedHosts {
	let changed = all ?? hosts;
	if (dropHosts) changed = dropHosts.any ? noHosts() : withoutHosts(changed, dropHosts);
	if (more?.any) return { ...noHosts(), any: true };
	if (!more) return changed;
	const sum = noHosts();
	addHosts(sum, changed);
	addHosts(sum, more);
	return sum;
}

function withoutHosts(hosts: AllowedHosts, less: AllowedHosts): AllowedHosts {
	const rest = (key: "addresses" | "subnets" | "names" | "regexps" | "likePatterns") =>
		hosts[key].filter((host) => !less[key].includes(host));
	return {
		...(hosts.any && { any: true }),
		...(hosts.local && !less.local && { local: true }),
		addresses: rest("addresses"),
		subnets: rest("subnets"),
		names: rest("names"),
		regexps: rest("regexps"),
		likePatterns: rest("likePatterns"),
	};
}

/** A user as `CREATE USER` makes it out of a new one, or `ALTER USER` out of an old one. */
export function changeUser(user: User, query: CreateUserQuery, parts: ResolvedParts): User {
	const { auth, defaultDatabase, newName, alter } = query;
	const { defaultRoles, settings, grantees } = parts;
	let changed: User = {
		...user,
		name: newName ?? user.name,
		hosts: changeHosts(user.hosts, query),
		...(auth && { auth }),
		...(defaultDatabase !== undefined && { defaultDatabase: defaultDatabase ?? "" }),
		...(settings && { settings }),
		...(grantees && { grantees }),
	};
	if (!defaultRoles) return changed;
	if (!alter && !defaultRoles.all) {
		let { roles } = changed;
		for (const id of defaultRoles.ids) roles = grantRole(roles, id, false);
		changed = { ...changed, roles };
	}
	return withDefaultRoles(changed, defaultRoles);
}

export const changeRole = (role: Role, { newName }: CreateRoleQuery, { settings }: ResolvedParts): Role => ({
	...role,
	name: newName ?? role.name,
	...(settings && { settings }),
});

export const changeProfile = (
	profile: SettingsProfile,
	{ newName }: CreateSettingsProfileQuery,
	{ settings, to }: ResolvedParts,
): SettingsProfile => ({ ...profile, name: newName ?? profile.name, ...(settings && { settings }), ...(to && { to }) });

export function changeRowPolicy(policy: RowPolicy, query: CreateRowPolicyQuery, { to }: ResolvedParts): RowPolicy {
	const { newName, restrictive, filters } = query;
	const place = { ...policy.place, name: newName ?? policy.place.name };
	const filter = filters.at(-1);
	return {
		...policy,
		name: policyName(place),
		place,
		...(restrictive !== undefined && { restrictive }),
		...(filter !== undefined && { filter: filter ? formatNode(filter) : "" }),
		...(to && { to }),
	};
}

export function changeQuota(quota: Quota, { newName, keyType, limits }: CreateQuotaQuery, { to }: ResolvedParts): Quota {
	const bySeconds = new Map(quota.limits.map((limit) => [limit.seconds, limit] as const));
	for (const { drop, ...limit } of limits) {
		if (drop) bySeconds.delete(limit.seconds);
		else bySeconds.set(limit.seconds, limit as QuotaLimits);
	}
	return {
		...quota,
		name: newName ?? quota.name,
		keyType: keyType ?? quota.keyType,
		limits: [...bySeconds.values()].sort((a, b) => a.seconds - b.seconds),
		...(to && { to }),
	};
}

/** The condition of a policy; throws if its text cannot be read. */
export const policyCondition = ({ filter }: RowPolicy): Expression | undefined => (filter === "" ? undefined : parseExpression(filter));
