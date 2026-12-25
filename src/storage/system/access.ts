import { type NameOf, writeSet } from "../../access/definitions.ts";
import {
	type Entity,
	type EntityOf,
	type EntitySet,
	type EntityType,
	isIn,
	type Role,
	type SettingsElement,
	type User,
} from "../../access/entities.ts";
import { type QuotaInterval, type QuotaUsage, resources } from "../../access/quotas.ts";
import type { EnabledRoles, SessionAccess } from "../../access/session-access.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { accessNames, accessRights } from "../../parser/access-types.ts";
import type { AllowedHosts, QuotaLimits } from "../../parser/ast.ts";
import { type Cell, defineTable, type SystemColumns, type SystemTableDefinition } from "./system-table.ts";

/** Users, roles, rights, quotas, row policies and settings profiles. The tables are empty in an engine that has no users. */

const accessType = `enum16(${accessRights.map(([name], i) => `'${name}' = ${i}`).join(", ")})`;

const list = (names: string): string[] => names.split(",").map((name) => name.trim());

/** A table that can only be read with some rights. */
const guardedTable = <Item>(rights: string, definition: SystemTableDefinition<Item>) =>
	defineTable<Item>({
		...definition,
		items(context) {
			context.engine.access?.check(context, { rights });
			return definition.items(context);
		},
	});

/** An entity with its id and the name of the storage that has it. */
interface Stored<T extends Entity> {
	readonly id: string;
	readonly entity: T;
	readonly storage: string;
}

const storedEntities = <Type extends EntityType>({ engine }: QueryContext, type: Type): Stored<EntityOf<Type>>[] =>
	Array.from(engine.access?.storages.entities(type) ?? [], ([id, entity, { name }]) => ({ id, entity, storage: name }));

const entityColumns: SystemColumns<Stored<Entity>> = {
	name: ["string", ({ entity }) => entity.name],
	id: ["uuid", ({ id }) => id],
	storage: ["string", ({ storage }) => storage],
};

const nameOf =
	({ engine }: QueryContext): NameOf =>
	(id) =>
		engine.access?.storages.nameOf(id);

/** Three columns that tell who is in a set. */
const setColumns = <T extends Entity>(prefix: string, all: string, setOf: (entity: T) => EntitySet): SystemColumns<Stored<T>> => ({
	[`${prefix}_${all}`]: ["uint8", ({ entity }) => setOf(entity).all],
	[`${prefix}_list`]: ["array(string)", ({ entity }, context) => writeSet(setOf(entity), nameOf(context)).names],
	[`${prefix}_except`]: ["array(string)", ({ entity }, context) => writeSet(setOf(entity), nameOf(context)).exceptNames],
});

// Users and roles

function authParameters({ auth }: User): string {
	const { type, server = "", realm = "" } = auth;
	if (type === "ldap") return JSON.stringify({ server });
	return type === "kerberos" ? JSON.stringify({ realm }) : "{}";
}

/** Whoever may come from anywhere has only the network `::/0`. */
const hostCell =
	(give: (hosts: AllowedHosts) => Cell, anywhere: Cell = []) =>
	({ entity: { hosts } }: Stored<User>): Cell =>
		hosts.any ? anywhere : give(hosts);

/** A right of a user or a role, or a column for which it is granted. */
interface Grant {
	readonly owner: User | Role;
	readonly access: string;
	readonly database?: string | undefined;
	readonly table?: string | undefined;
	readonly column?: string | undefined;
	readonly isRevoke?: boolean | undefined;
	readonly grantOption?: boolean | undefined;
}

const usersAndRoles = (context: QueryContext): (User | Role)[] =>
	[...storedEntities(context, "user"), ...storedEntities(context, "role")].map(({ entity }) => entity);

const ownerColumns: SystemColumns<{ readonly owner: Entity }> = {
	user_name: ["nullable(string)", ({ owner }) => (owner.type === "user" ? owner.name : null)],
	role_name: ["nullable(string)", ({ owner }) => (owner.type === "role" ? owner.name : null)],
};

function* grantsOf(context: QueryContext): Generator<Grant, void> {
	for (const owner of usersAndRoles(context)) {
		for (const { flags, columns, ...place } of owner.rights.elements()) {
			for (const access of accessNames(flags)) {
				if (!columns) yield { owner, access, ...place };
				for (const column of columns ?? []) yield { owner, access, ...place, column };
			}
		}
	}
}

interface RoleGrant {
	readonly owner: User | Role;
	readonly role: string;
	readonly isDefault: boolean;
	readonly withAdminOption: boolean;
}

function* roleGrants(context: QueryContext): Generator<RoleGrant, void> {
	const name = nameOf(context);
	for (const owner of usersAndRoles(context)) {
		const { all, withAdminOption } = owner.roles;
		for (const id of all) {
			const role = name(id);
			if (role === undefined) continue;
			const isDefault = owner.type === "role" || isIn(owner.defaultRoles, id);
			yield { owner, role, isDefault, withAdminOption: withAdminOption.has(id) };
		}
	}
}

/** A role that counts for the user who asks. */
interface OwnRole {
	readonly id: string;
	readonly access: SessionAccess;
}

const ownRoles =
	(which: (roles: EnabledRoles) => Iterable<string>) =>
	({ engine, session }: QueryContext): OwnRole[] => {
		const access = engine.access?.of(session);
		return access ? Array.from(which(access.roles), (id) => ({ id, access })) : [];
	};

const roleColumns: SystemColumns<OwnRole> = {
	role_name: ["string", ({ id }, context) => nameOf(context)(id)],
	with_admin_option: ["uint8", ({ id, access }) => access.roles.withAdminOption.has(id)],
};
const isDefaultRole = ({ id, access }: OwnRole): boolean => isIn(access.user.defaultRoles, id);

// Quotas

const amountType = (resource: string) => `nullable(${resource === "execution_time" ? "float64" : "uint64"})`;

interface QuotaLimit {
	readonly quota: string;
	readonly limits: QuotaLimits;
}

/** An interval of a quota that is in use; a quota without intervals has one row all the same. */
interface QuotaUse {
	readonly usage: QuotaUsage;
	readonly interval?: QuotaInterval;
}

const usesOf = (usages: Iterable<QuotaUsage>): QuotaUse[] =>
	[...usages].flatMap((usage): QuotaUse[] =>
		usage.intervals.length === 0 ? [{ usage }] : usage.intervals.map((interval) => ({ usage, interval })),
	);

const ownUsage = ({ engine, session }: QueryContext): QuotaUsage | undefined => engine.access?.usageOf(session);

const intervalColumn = (type: string, cell: (interval: QuotaInterval) => Cell): SystemColumns<QuotaUse>[string] => [
	`nullable(${type})`,
	({ interval }) => (interval ? cell(interval) : null),
];

const usageColumns: SystemColumns<QuotaUse> = {
	start_time: intervalColumn("datetime", ({ end, seconds }) => end - seconds * 1000),
	end_time: intervalColumn("datetime", ({ end }) => end),
	duration: intervalColumn("uint32", ({ seconds }) => seconds),
	...Object.fromEntries(
		resources.flatMap((resource) => [
			[resource, [amountType(resource), ({ interval }: QuotaUse) => interval?.amountOf(resource) ?? null]],
			[`max_${resource}`, [amountType(resource), ({ interval }: QuotaUse) => interval?.max[resource] ?? null]],
		]),
	),
};

const quotaColumns: SystemColumns<QuotaUse> = {
	quota_name: ["string", ({ usage }) => usage.name],
	quota_key: ["string", ({ usage }) => usage.key],
};

// Settings profiles

interface ProfileElement {
	readonly owner: Entity;
	readonly index: number;
	readonly element: SettingsElement;
	/** The profile whose settings count too. */
	readonly parent: string | undefined;
}

function* profileElements(context: QueryContext): Generator<ProfileElement, void> {
	const name = nameOf(context);
	const profiles = storedEntities(context, "settings_profile").map(({ entity }) => entity);
	for (const owner of [...usersAndRoles(context), ...profiles]) {
		for (const [index, element] of owner.settings.entries()) {
			const { value, min, max, writability, parent: id } = element;
			const parent = id === undefined ? undefined : name(id);
			if ((value ?? min ?? max ?? writability ?? parent) !== undefined) yield { owner, index, element, parent };
		}
	}
}

const elementColumn = (cell: (element: SettingsElement) => string | undefined): SystemColumns<ProfileElement>[string] => [
	"nullable(string)",
	({ element }) => cell(element) ?? null,
];

export const accessTables = [
	guardedTable<Stored<User>>("SHOW USERS", {
		name: "users",
		columns: {
			...entityColumns,
			auth_type: [
				"enum8('no_password' = 0, 'plaintext_password' = 1, 'sha256_password' = 2, 'double_sha1_password' = 3, 'ldap' = 4, 'kerberos' = 5)",
				({ entity }) => entity.auth.type,
			],
			auth_params: ["string", ({ entity }) => authParameters(entity)],
			host_ip: ["array(string)", hostCell(({ addresses, subnets }) => [...addresses, ...subnets], ["::/0"])],
			host_names: ["array(string)", hostCell(({ local, names }) => [...(local ? ["localhost"] : []), ...names])],
			host_names_regexp: ["array(string)", hostCell(({ regexps }) => regexps)],
			host_names_like: ["array(string)", hostCell(({ likePatterns }) => likePatterns)],
			...setColumns<User>("default_roles", "all", ({ defaultRoles }) => defaultRoles),
			...setColumns<User>("grantees", "any", ({ grantees }) => grantees),
			default_database: ["string", ({ entity }) => entity.defaultDatabase],
		},
		items: (context) => storedEntities(context, "user"),
	}),
	guardedTable<Grant>("SHOW USERS, SHOW ROLES", {
		name: "grants",
		columns: {
			...ownerColumns,
			access_type: [accessType, ({ access }) => access],
			database: ["nullable(string)", ({ database }) => database ?? null],
			table: ["nullable(string)", ({ table }) => table ?? null],
			column: ["nullable(string)", ({ column }) => column ?? null],
			is_partial_revoke: ["uint8", ({ isRevoke }) => isRevoke],
			grant_option: ["uint8", ({ grantOption }) => grantOption],
		},
		items: grantsOf,
	}),
	defineTable<(typeof accessRights)[number]>({
		name: "privileges",
		columns: {
			privilege: [accessType, ([name]) => name],
			aliases: ["array(string)", ([, , , otherNames]) => (otherNames ? list(otherNames) : [])],
			level: [
				"nullable(enum8('GLOBAL' = 0, 'DATABASE' = 1, 'TABLE' = 2, 'DICTIONARY' = 3, 'VIEW' = 4, 'COLUMN' = 5, 'NAMED_COLLECTION' = 6, 'USER_NAME' = 7, 'TABLE_ENGINE' = 8))",
				([, target]) => (target === "group" ? null : target.toUpperCase()),
			],
			parent_group: [`nullable(${accessType})`, ([, , parent]) => (parent === "NONE" ? null : parent)],
		},
		items: () => accessRights,
	}),
	guardedTable<Stored<Role>>("SHOW ROLES", {
		name: "roles",
		columns: entityColumns,
		items: (context) => storedEntities(context, "role"),
	}),
	guardedTable<RoleGrant>("SHOW USERS, SHOW ROLES", {
		name: "role_grants",
		columns: {
			...ownerColumns,
			granted_role_name: ["string", ({ role }) => role],
			granted_role_is_default: ["uint8", ({ isDefault }) => isDefault],
			with_admin_option: ["uint8", ({ withAdminOption }) => withAdminOption],
		},
		items: roleGrants,
	}),
	defineTable<OwnRole>({
		name: "current_roles",
		columns: { ...roleColumns, is_default: ["uint8", isDefaultRole] },
		items: ownRoles(({ current }) => current),
	}),
	defineTable<OwnRole>({
		name: "enabled_roles",
		columns: {
			...roleColumns,
			is_current: ["uint8", ({ id, access }) => access.roles.current.has(id)],
			is_default: ["uint8", isDefaultRole],
		},
		items: ownRoles(({ enabled }) => enabled),
	}),
	guardedTable<Stored<EntityOf<"quota">>>("SHOW QUOTAS", {
		name: "quotas",
		columns: {
			...entityColumns,
			keys: [
				"array(enum8('user_name' = 1, 'ip_address' = 2, 'forwarded_ip_address' = 3, 'client_key' = 4))",
				({ entity: { keyType } }) => (keyType === "none" ? [] : keyType.split("_or_")),
			],
			durations: ["array(uint32)", ({ entity }) => entity.limits.map(({ seconds }) => seconds)],
			...setColumns<EntityOf<"quota">>("apply_to", "all", ({ to }) => to),
		},
		items: (context) => storedEntities(context, "quota"),
	}),
	guardedTable<QuotaLimit>("SHOW QUOTAS", {
		name: "quota_limits",
		columns: {
			quota_name: ["string", ({ quota }) => quota],
			duration: ["uint32", ({ limits }) => limits.seconds],
			is_randomized_interval: ["uint8", ({ limits }) => limits.randomized],
			...Object.fromEntries(
				resources.map((resource) => [
					`max_${resource}`,
					[amountType(resource), ({ limits }: QuotaLimit) => limits.max?.[resource] ?? null] as const,
				]),
			),
		},
		items: (context) =>
			storedEntities(context, "quota").flatMap(({ entity }) => entity.limits.map((limits) => ({ quota: entity.name, limits }))),
	}),
	guardedTable<QuotaUse>("SHOW QUOTAS", {
		name: "quota_usage",
		columns: { ...quotaColumns, ...usageColumns },
		items(context) {
			const usage = ownUsage(context);
			return usage ? usesOf([usage]) : [];
		},
	}),
	guardedTable<QuotaUse>("SHOW QUOTAS", {
		name: "quotas_usage",
		columns: {
			...quotaColumns,
			is_current: ["uint8", ({ usage }, context) => usage.id === ownUsage(context)?.id],
			...usageColumns,
		},
		items: ({ engine }) => usesOf(engine.access?.quotas.all() ?? []),
	}),
	guardedTable<Stored<EntityOf<"row_policy">>>("SHOW ROW POLICIES", {
		name: "row_policies",
		columns: {
			name: entityColumns.name!,
			short_name: ["string", ({ entity }) => entity.place.name],
			database: ["string", ({ entity }) => entity.place.database],
			table: ["string", ({ entity }) => entity.place.table],
			id: entityColumns.id!,
			storage: entityColumns.storage!,
			select_filter: ["nullable(string)", ({ entity }) => entity.filter || null],
			is_restrictive: ["uint8", ({ entity }) => entity.restrictive],
			...setColumns<EntityOf<"row_policy">>("apply_to", "all", ({ to }) => to),
		},
		items: (context) => storedEntities(context, "row_policy"),
	}),
	guardedTable<Stored<EntityOf<"settings_profile">>>("SHOW SETTINGS PROFILES", {
		name: "settings_profiles",
		columns: {
			...entityColumns,
			num_elements: ["uint64", ({ entity }) => entity.settings.length],
			...setColumns<EntityOf<"settings_profile">>("apply_to", "all", ({ to }) => to),
		},
		items: (context) => storedEntities(context, "settings_profile"),
	}),
	guardedTable<ProfileElement>("SHOW SETTINGS PROFILES", {
		name: "settings_profile_elements",
		columns: {
			profile_name: ["nullable(string)", ({ owner }) => (owner.type === "settings_profile" ? owner.name : null)],
			...ownerColumns,
			index: ["uint64", ({ index }) => index],
			setting_name: elementColumn(({ setting }) => setting),
			value: elementColumn(({ value }) => value),
			min: elementColumn(({ min }) => min),
			max: elementColumn(({ max }) => max),
			writability: [
				"nullable(enum8('WRITABLE' = 0, 'CONST' = 1, 'CHANGEABLE_IN_READONLY' = 2))",
				({ element }) => element.writability?.toUpperCase() ?? null,
			],
			inherit_profile: ["nullable(string)", ({ parent }) => parent ?? null],
		},
		items: profileElements,
	}),
	defineTable<readonly [index: number, storage: { name: string; kind: string; parameters: Readonly<Record<string, string>> }]>({
		name: "user_directories",
		columns: {
			name: ["string", ([, { name }]) => name],
			type: ["string", ([, { kind }]) => kind],
			params: ["string", ([, { parameters }]) => JSON.stringify(parameters).replaceAll("/", "\\/")],
			precedence: ["uint64", ([index]) => index + 1],
		},
		items: ({ engine }) => engine.access?.storages.storages.entries() ?? [],
	}),
];
