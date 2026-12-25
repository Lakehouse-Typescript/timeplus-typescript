import type { ErrorCodeName } from "../common/error-codes.ts";
import type { AccessEntity, AllowedHosts, Authentication, QuotaLimits, RowPolicyName } from "../parser/ast.ts";
import { backQuote, backQuoteIfNeeded } from "../parser/quoting.ts";
import { AccessRights } from "./rights.ts";

/** Users, roles, row policies, quotas and settings profiles. They refer to each other by id and are never changed, only replaced. */

export type EntityType = AccessEntity;

/** Users and roles, or all but some of them. */
export interface EntitySet {
	readonly all: boolean;
	readonly ids: ReadonlySet<string>;
	readonly exceptIds: ReadonlySet<string>;
}

export const everybody: EntitySet = { all: true, ids: new Set(), exceptIds: new Set() };
export const nobody: EntitySet = { all: false, ids: new Set(), exceptIds: new Set() };

export const setOf = (ids: Iterable<string>): EntitySet => ({ all: false, ids: new Set(ids), exceptIds: new Set() });

/** Whether the set has an entity, or a user because of one of the roles that are enabled for them. */
export function isIn({ all, ids, exceptIds }: EntitySet, id: string, roles: Iterable<string> = []): boolean {
	const has = (set: ReadonlySet<string>) => {
		if (set.has(id)) return true;
		for (const role of roles) if (set.has(role)) return true;
		return false;
	};
	return (all || has(ids)) && !has(exceptIds);
}

/** Roles that a user or another role has. */
export interface GrantedRoles {
	readonly all: ReadonlySet<string>;
	/** Those that may be passed on. */
	readonly withAdminOption: ReadonlySet<string>;
}

const noRoles: GrantedRoles = { all: new Set(), withAdminOption: new Set() };

export type Writability = "writable" | "const" | "changeable_in_readonly";

/** A setting with its limits, or another profile whose settings count too. Values are texts as in `Settings`. */
export interface SettingsElement {
	readonly parent?: string | undefined;
	/** As it was written; it can be another name of the setting. */
	readonly setting?: string | undefined;
	readonly value?: string | undefined;
	readonly min?: string | undefined;
	readonly max?: string | undefined;
	readonly writability?: Writability | undefined;
}

export interface User {
	readonly type: "user";
	readonly name: string;
	readonly auth: Authentication;
	readonly hosts: AllowedHosts;
	readonly rights: AccessRights;
	readonly roles: GrantedRoles;
	readonly defaultRoles: EntitySet;
	readonly settings: readonly SettingsElement[];
	/** To whom the user may give rights. */
	readonly grantees: EntitySet;
	readonly defaultDatabase: string;
}

export interface Role {
	readonly type: "role";
	readonly name: string;
	readonly rights: AccessRights;
	readonly roles: GrantedRoles;
	readonly settings: readonly SettingsElement[];
}

export interface SettingsProfile {
	readonly type: "settings_profile";
	readonly name: string;
	readonly settings: readonly SettingsElement[];
	readonly to: EntitySet;
}

export interface RowPolicy {
	readonly type: "row_policy";
	/** `name ON database.table` */
	readonly name: string;
	readonly place: Required<RowPolicyName>;
	/** The condition as text; empty if there is none. */
	readonly filter: string;
	readonly restrictive: boolean;
	readonly to: EntitySet;
}

export interface Quota {
	readonly type: "quota";
	readonly name: string;
	readonly keyType: string;
	/** Sorted by the length of the interval. */
	readonly limits: readonly QuotaLimits[];
	readonly to: EntitySet;
}

export type Entity = User | Role | SettingsProfile | RowPolicy | Quota;
export type EntityOf<Type extends EntityType> = Extract<Entity, { type: Type }>;

export const anyHosts = (): AllowedHosts => ({ any: true, addresses: [], subnets: [], names: [], regexps: [], likePatterns: [] });

export const newUser = (name: string): User => ({
	type: "user",
	name,
	auth: { type: "no_password" },
	hosts: anyHosts(),
	rights: new AccessRights(),
	roles: noRoles,
	defaultRoles: everybody,
	settings: [],
	grantees: everybody,
	defaultDatabase: "",
});
export const newRole = (name: string): Role => ({ type: "role", name, rights: new AccessRights(), roles: noRoles, settings: [] });
export const newProfile = (name: string): SettingsProfile => ({ type: "settings_profile", name, settings: [], to: nobody });
export const newQuota = (name: string): Quota => ({ type: "quota", name, keyType: "none", limits: [], to: nobody });
export const newRowPolicy = (place: Required<RowPolicyName>): RowPolicy => ({
	type: "row_policy",
	name: policyName(place),
	place,
	filter: "",
	restrictive: false,
	to: nobody,
});

export const policyName = ({ name, database, table }: Required<RowPolicyName>): string =>
	`${backQuoteIfNeeded(name)} ON ${backQuoteIfNeeded(database)}.${backQuoteIfNeeded(table)}`;

/** The order in which entities of all types are shown. */
export const entityTypes = ["user", "role", "settings_profile", "row_policy", "quota"] as const satisfies readonly EntityType[];

/** What messages call them, and the error if one is missing. */
export const entityWords: Readonly<Record<EntityType, readonly [word: string, missing: ErrorCodeName]>> = {
	user: ["user", "UNKNOWN_USER"],
	role: ["role", "UNKNOWN_ROLE"],
	settings_profile: ["settings profile", "THERE_IS_NO_PROFILE"],
	row_policy: ["row policy", "UNKNOWN_ROW_POLICY"],
	quota: ["quota", "UNKNOWN_QUOTA"],
};

/** ``user `name` `` */
export const nameWithType = ({ type, name }: Pick<Entity, "type" | "name">): string => `${entityWords[type][0]} ${backQuote(name)}`;

/** A set with one more or one less element. */
const withId = (set: ReadonlySet<string>, id: string): ReadonlySet<string> => (set.has(id) ? set : new Set(set).add(id));
function withoutId(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
	if (!set.has(id)) return set;
	const rest = new Set(set);
	rest.delete(id);
	return rest;
}

export const grantRole = ({ all, withAdminOption }: GrantedRoles, id: string, admin: boolean): GrantedRoles => ({
	all: withId(all, id),
	withAdminOption: admin ? withId(withAdminOption, id) : withAdminOption,
});

/** With `onlyOption` the role stays and only the right to pass it on is taken away. */
export const revokeRole = ({ all, withAdminOption }: GrantedRoles, id: string, onlyOption: boolean): GrantedRoles => ({
	all: onlyOption ? all : withoutId(all, id),
	withAdminOption: withoutId(withAdminOption, id),
});
