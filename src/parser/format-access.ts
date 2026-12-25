import { quotaResources } from "./access-entities.ts";
import { accessNames } from "./access-types.ts";
import type {
	AccessEntity,
	AccessPlace,
	AccessRight,
	AllowedHosts,
	Authentication,
	CreateQuotaQuery,
	CreateRoleQuery,
	CreateRowPolicyQuery,
	CreateSettingsProfileQuery,
	CreateUserQuery,
	DropAccessEntityQuery,
	GrantQuery,
	QuotaLimits,
	RolesOrUsers,
	RowPolicyName,
	SetRoleQuery,
	SettingsProfileElement,
	ShowAccessEntitiesQuery,
	ShowCreateAccessEntityQuery,
	ShowGrantsQuery,
} from "./ast.ts";
import { formatNode, formatSettingName, type Printer } from "./format.ts";
import { backQuote, backQuoteIfNeeded, formatLiteral, quoteString } from "./quoting.ts";

/** Printing of statements on users, roles and rights. */

const formatNames = (names: readonly string[]): string => names.map(backQuoteIfNeeded).join(", ");

function formatRoles(set: RolesOrUsers): string {
	const { names, currentUser, exceptNames, exceptCurrentUser } = set;
	const list = (names: readonly string[], withCurrent = false) =>
		[...names.map(backQuoteIfNeeded), ...(withCurrent ? ["CURRENT_USER"] : [])].join(", ");
	if (isEmptySet(set)) return "NONE";
	const base = set.all ? (set.any ? "ANY" : "ALL") : list(names, currentUser);
	return exceptNames.length > 0 || exceptCurrentUser ? `${base} EXCEPT ${list(exceptNames, exceptCurrentUser)}` : base;
}
const isEmptySet = ({ all, names, currentUser }: RolesOrUsers) => !all && names.length === 0 && !currentUser;

const writabilityWords = { writable: "WRITABLE", const: "CONST", changeable_in_readonly: "CHANGEABLE_IN_READONLY" };

function formatElement(element: SettingsProfileElement): string {
	const { parentProfile, inherit, setting, value, min, max, writability } = element;
	if (parentProfile !== undefined) return `${inherit ? "INHERIT" : "PROFILE"} ${backQuoteIfNeeded(parentProfile)}`;
	let text = formatSettingName(setting!);
	// A constraint of `NULL` is the same as none.
	if (value && value.type !== "null") text += ` = ${formatLiteral(value)}`;
	if (min && min.type !== "null") text += ` MIN ${formatLiteral(min)}`;
	if (max && max.type !== "null") text += ` MAX ${formatLiteral(max)}`;
	return writability ? `${text} ${writabilityWords[writability]}` : text;
}

interface Head {
	alter?: boolean;
	ifExists?: boolean;
	ifNotExists?: boolean;
	orReplace?: boolean;
	settings?: SettingsProfileElement[];
	roles?: RolesOrUsers;
}

function formatHead(what: string, { alter, ifExists, ifNotExists, orReplace }: Head): string {
	const flags = ifExists ? " IF EXISTS" : ifNotExists ? " IF NOT EXISTS" : orReplace ? " OR REPLACE" : "";
	return `${alter ? "ALTER" : "CREATE"} ${what}${flags} `;
}

/** Empty clauses are shown only in `ALTER`, where they remove something. */
function formatSettingsClause({ settings, alter }: Head): string {
	if (!settings || (settings.length === 0 && !alter)) return "";
	return ` SETTINGS ${settings.map(formatElement).join(", ") || "NONE"}`;
}
const formatToRoles = ({ roles, alter }: Head): string => (roles && (!isEmptySet(roles) || alter) ? ` TO ${formatRoles(roles)}` : "");

// Users

/** Without its secret only the way of the check is written. */
function formatAuthentication({ type, password, hash, server, realm }: Authentication): string {
	if (type.endsWith("password") && type !== "no_password" && (password ?? hash) === undefined) return ` IDENTIFIED WITH ${type}`;
	switch (type) {
		case "no_password":
			return " NOT IDENTIFIED";
		case "plaintext_password":
			return ` IDENTIFIED WITH plaintext_password BY ${quoteString(password!)}`;
		case "sha256_password":
			return ` IDENTIFIED WITH sha256_hash BY ${quoteString(hash!)}`;
		case "double_sha1_password":
			return ` IDENTIFIED WITH double_sha1_hash BY ${quoteString(hash!)}`;
		case "ldap":
			return ` IDENTIFIED WITH ldap SERVER ${quoteString(server!)}`;
		case "kerberos":
			return ` IDENTIFIED WITH kerberos${realm ? ` REALM ${quoteString(realm)}` : ""}`;
	}
}

function formatHosts(prefix: string, hosts: AllowedHosts | undefined): string {
	if (!hosts) return "";
	const kinds = [
		["IP", [...hosts.addresses, ...hosts.subnets]],
		["NAME", hosts.names],
		["REGEXP", hosts.regexps],
		["LIKE", hosts.likePatterns],
	] as const;
	const parts = kinds.filter(([, list]) => list.length > 0).map(([word, list]) => `${word} ${list.map(quoteString).join(", ")}`);
	if (hosts.local) parts.unshift("LOCAL");
	return `${prefix} HOST ${hosts.any ? "ANY" : parts.join(", ") || "NONE"}`;
}

export function writeCreateUser(out: Printer, node: CreateUserQuery): void {
	const { newName, auth, defaultDatabase, defaultRoles, grantees } = node;
	const names = node.names.map(({ name, host }) => backQuoteIfNeeded(name) + (host === undefined ? "" : `@${backQuoteIfNeeded(host)}`));
	out.write(formatHead("USER", node) + names.join(", "));
	if (newName !== undefined) out.write(` RENAME TO ${quoteString(newName)}`);
	if (auth) out.write(formatAuthentication(auth));
	out.write(formatHosts("", node.hosts) + formatHosts(" ADD", node.addHosts) + formatHosts(" DROP", node.dropHosts));
	if (defaultDatabase !== undefined) {
		out.write(` DEFAULT DATABASE ${defaultDatabase === null ? "NONE" : backQuoteIfNeeded(defaultDatabase)}`);
	}
	if (defaultRoles) out.write(` DEFAULT ROLE ${formatRoles(defaultRoles)}`);
	out.write(formatSettingsClause(node));
	if (grantees) out.write(` GRANTEES ${formatRoles(grantees)}`);
}

// Roles, profiles, quotas, policies

const renamed = (newName: string | undefined, quote: (text: string) => string): string =>
	newName === undefined ? "" : ` RENAME TO ${quote(newName)}`;

export function writeCreateRole(out: Printer, node: CreateRoleQuery): void {
	out.write(formatHead("ROLE", node) + formatNames(node.names) + renamed(node.newName, quoteString) + formatSettingsClause(node));
}

export function writeCreateSettingsProfile(out: Printer, node: CreateSettingsProfileQuery): void {
	out.write(formatHead("SETTINGS PROFILE", node) + formatNames(node.names) + renamed(node.newName, quoteString));
	out.write(formatSettingsClause(node) + formatToRoles(node));
}

const longUnits = [
	["year", 31556952],
	["quarter", 7889238],
	["month", 2629746],
	["week", 604800],
	["day", 86400],
	["hour", 3600],
	["minute", 60],
] as const;

function formatLimits({ randomized, seconds, drop, max }: QuotaLimits): string {
	const [unit, length] = (seconds > 0 && longUnits.find(([, length]) => seconds % length === 0)) || ["second", 1];
	const head = ` FOR${randomized ? " RANDOMIZED" : ""} INTERVAL ${seconds / length} ${unit}`;
	if (drop) return `${head} NO LIMITS`;
	const limits = quotaResources.filter((name) => Object.hasOwn(max, name)).map((name) => ` ${name} = ${max[name]}`);
	return `${head}${limits.length > 0 ? ` MAX${limits.join(",")}` : " TRACKING ONLY"}`;
}

export function writeCreateQuota(out: Printer, node: CreateQuotaQuery): void {
	const { keyType } = node;
	out.write(formatHead("QUOTA", node) + formatNames(node.names) + renamed(node.newName, backQuote));
	if (keyType === "none") out.write(" NOT KEYED");
	else if (keyType !== undefined) out.write(` KEYED BY ${keyType.replace("_or_", ", ")}`);
	out.write(node.limits.map(formatLimits).join(",") + formatToRoles(node));
}

const formatPlace = ({ anyDatabase, database, table }: AccessPlace): string =>
	anyDatabase
		? "*.*"
		: `${database === undefined ? "" : `${backQuoteIfNeeded(database)}.`}${table === undefined ? "*" : backQuoteIfNeeded(table)}`;

function formatPolicyNames(policies: readonly RowPolicyName[]): string {
	const names = policies.map(({ name }) => backQuoteIfNeeded(name));
	const tables = policies.map(formatPlace);
	if (names.every((name) => name === names[0])) return `${names[0]} ON ${tables.join(", ")}`;
	if (tables.every((table) => table === tables[0])) return `${names.join(", ")} ON ${tables[0]}`;
	return names.map((name, i) => `${name} ON ${tables[i]}`).join(", ");
}

export function writeCreateRowPolicy(out: Printer, node: CreateRowPolicyQuery): void {
	out.write(formatHead("ROW POLICY", node) + formatPolicyNames(node.names) + renamed(node.newName, backQuote));
	if (node.restrictive !== undefined) out.write(` AS ${node.restrictive ? "restrictive" : "permissive"}`);
	const filters = node.filters.map((filter) => (filter ? formatNode(filter, { multiline: out.multiline }) : "NONE"));
	for (const filter of new Set(filters)) out.write(` FOR SELECT USING ${filter}`);
	out.write(formatToRoles(node));
}

// Names of entities

const entityNames: Readonly<Record<AccessEntity, [one: string, many: string]>> = {
	user: ["USER", "USERS"],
	role: ["ROLE", "ROLES"],
	settings_profile: ["SETTINGS PROFILE", "SETTINGS PROFILES"],
	row_policy: ["ROW POLICY", "ROW POLICIES"],
	quota: ["QUOTA", "QUOTAS"],
};

export function writeDropAccessEntity(out: Printer, { entity, ifExists, names, rowPolicies }: DropAccessEntityQuery): void {
	out.write(`DROP ${entityNames[entity][0]}${ifExists ? " IF EXISTS" : ""} `);
	out.write(rowPolicies ? formatPolicyNames(rowPolicies) : formatNames(names));
}

/** What `SHOW` statements are about. */
export function shownEntities(node: ShowAccessEntitiesQuery | ShowCreateAccessEntityQuery): string {
	const [one, many] = entityNames[node.entity];
	if (node.kind === "show_access_entities") {
		return node.only ? `${node.only.toUpperCase()} ${node.entity === "quota" ? one : many}` : many;
	}
	const count = node.names.length + (node.rowPolicies?.length ?? 0) + (node.current ? 1 : 0);
	return count !== 1 || node.all || node.shortName !== undefined || node.on ? many : one;
}

export function writeShowEntities(out: Printer, node: ShowAccessEntitiesQuery | ShowCreateAccessEntityQuery): void {
	out.write(`${node.kind === "show_access_entities" ? "SHOW" : "SHOW CREATE"} ${shownEntities(node)}`);
	if (node.kind === "show_create_access_entity") {
		if (node.names.length > 0) out.write(` ${formatNames(node.names)}`);
		if (node.rowPolicies) out.write(` ${formatPolicyNames(node.rowPolicies)}`);
	}
	if (node.shortName !== undefined) out.write(` ${backQuoteIfNeeded(node.shortName)}`);
	if (node.on) out.write(` ON ${formatPlace(node.on)}`);
}

// Rights

function formatRights(rights: readonly AccessRight[]): string {
	let text = "";
	rights.forEach((right, i) => {
		const names = accessNames(right.flags);
		if (names.length === 0) return;
		const columns = right.columns ? `(${formatNames(right.columns)})` : "";
		text += (text === "" ? "" : ", ") + names.map((name) => name + columns).join(", ");
		const next = rights[i + 1];
		if (!next || formatPlace(next) !== formatPlace(right)) text += ` ON ${formatPlace(right)}`;
	});
	return text || "USAGE ON *.*";
}

export function writeGrant(out: Printer, node: GrantQuery): void {
	const isRevoke = node.kind === "revoke";
	out.write(isRevoke ? "REVOKE" : node.replace ? "REPLACE GRANT" : "GRANT");
	const option = node.grantOption && node.rights.length > 0 ? "GRANT OPTION" : node.adminOption ? "ADMIN OPTION" : undefined;
	if (isRevoke && option) out.write(` ${option} FOR`);
	out.write(
		` ${node.roles ? formatRoles(node.roles) : formatRights(node.rights)} ${isRevoke ? "FROM" : "TO"} ${formatRoles(node.grantees)}`,
	);
	if (!isRevoke && option) out.write(` WITH ${option}`);
}

export function writeSetRole(out: Printer, { type, roles, to }: SetRoleQuery): void {
	out.write(type.toUpperCase().replaceAll("_", " "));
	if (roles) out.write(` ${formatRoles(roles)}`);
	if (to) out.write(` TO ${formatRoles(to)}`);
}

export function writeShowGrants(out: Printer, { for: set }: ShowGrantsQuery): void {
	const text = formatRoles(set);
	out.write(text === "CURRENT_USER" && set.currentUser ? "SHOW GRANTS" : `SHOW GRANTS FOR ${text}`);
}
