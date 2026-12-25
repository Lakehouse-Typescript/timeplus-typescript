import { stringToBytes } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { digest, sha1, sha256 } from "../common/hash/digest.ts";
import {
	parseNamesOrStrings,
	parseRoleName,
	parseRoleNames,
	parseToRoles,
	rolesOrUsersRule,
	rowPolicyNamesRule,
	userNamesRule,
	userNameText,
} from "./access.ts";
import { addHostName, addHostPattern, addHostRegexp, addHosts, addSubnet, noHosts } from "./access-hosts.ts";
import type {
	AllowedHosts,
	Authentication,
	CreateQuotaQuery,
	CreateRoleQuery,
	CreateRowPolicyQuery,
	CreateSettingsProfileQuery,
	CreateUserQuery,
	Expression,
	IntervalUnit,
	LiteralValue,
	QuotaLimits,
	SettingsProfileElement,
} from "./ast.ts";
import { expressionRule } from "./expressions.ts";
import { compoundNameRule, nameRule } from "./identifiers.ts";
import { parseIntervalKind } from "./intervals.ts";
import { Token } from "./lexer.ts";
import { literalRule, numberRule, stringRule } from "./literals.ts";
import { parseNameOrString } from "./objects.ts";
import { attempt, type Keyword, keyword, list, type Parser, parseMany, type Rule, rule } from "./parser.ts";
import { syntaxError } from "./syntax-error.ts";

/** `CREATE` and `ALTER` of users, roles, quotas, row policies and settings profiles. */

const IF_EXISTS = keyword("IF EXISTS");
const IF_NOT_EXISTS = keyword("IF NOT EXISTS");
const OR_REPLACE = keyword("OR REPLACE");
const RENAME_TO = keyword("RENAME TO");
const NONE = keyword("NONE");
const ANY = keyword("ANY");

interface HeadFlags {
	alter?: boolean;
	ifExists?: boolean;
	ifNotExists?: boolean;
	orReplace?: boolean;
}

/** Reads `CREATE USER IF NOT EXISTS` or `ALTER USER IF EXISTS`. */
function parseHead(parser: Parser, names: readonly string[], hint = true): HeadFlags | undefined {
	const words = headWords(names);
	const alter = words.alter.some((word) => parser.keyword(word, hint));
	if (!alter && !words.create.some((word) => parser.keyword(word, hint))) return undefined;
	if (alter) return { alter, ...(parser.keyword(IF_EXISTS) && { ifExists: true }) };
	if (parser.keyword(IF_NOT_EXISTS)) return { ifNotExists: true };
	return parser.keyword(OR_REPLACE, false) ? { orReplace: true } : {};
}
const headWords = (names: readonly string[]): Record<"alter" | "create", Keyword[]> => ({
	alter: names.map((name) => keyword(`ALTER ${name}`)),
	create: names.map((name) => keyword(`CREATE ${name}`)),
});

/** Reads clauses as long as one of them fits. */
function parseWhileAny(parser: Parser, clauses: readonly (() => boolean)[]): void {
	const fits = (clause: () => boolean) => {
		const start = parser.pos;
		if (clause()) return true;
		parser.pos = start;
		return false;
	};
	while (clauses.some(fits));
}

/** Reads `RENAME TO name` once, if a single entity is changed. */
const renameClause = (parser: Parser, node: HeadFlags & { names: unknown[]; newName?: string }, parseName: typeof parseRoleName) => () => {
	if (!node.alter || node.newName !== undefined || node.names.length !== 1 || !parser.keyword(RENAME_TO)) return false;
	const name = parseName(parser);
	if (name !== undefined) node.newName = name;
	return name !== undefined;
};

// Settings

const SETTINGS = keyword("SETTINGS");
const PROFILE = keyword("PROFILE");
const INHERIT = keyword("INHERIT");
const MIN = keyword("MIN");
const MAX = keyword("MAX");
const writabilityWords = [
	[keyword("READONLY"), "const"],
	[keyword("CONST"), "const"],
	[keyword("WRITABLE"), "writable"],
	[keyword("CHANGEABLE_IN_READONLY"), "changeable_in_readonly"],
] as const;

/** Reads `= 1`, `MIN = 1`, `MAX 1` or `READONLY` behind the name of a setting. */
function parseConstraint(parser: Parser, element: SettingsProfileElement): true | undefined {
	const value = (parser: Parser): LiteralValue | undefined => literalRule(parser)?.value;
	const equal = attempt(parser, () => (parser.token(Token.Equals) ? value(parser) : undefined));
	if (equal) {
		element.value = equal;
		return true;
	}
	const isLimit = attempt(parser, () => {
		const isMin = parser.keyword(MIN);
		if (!isMin && !parser.keyword(MAX)) return undefined;
		parser.token(Token.Equals);
		const limit = value(parser);
		if (limit) element[isMin ? "min" : "max"] = limit;
		return limit && true;
	});
	if (isLimit) return true;
	const writability = writabilityWords.find(([word]) => parser.keyword(word))?.[1];
	if (writability) element.writability = writability;
	return writability && true;
}

function parseSetting(parser: Parser): SettingsProfileElement | undefined {
	const name = compoundNameRule(parser)?.parts.join(".");
	if (name === undefined) return undefined;
	const element: SettingsProfileElement = { setting: name };
	let hasConstraint = false;
	while (parseConstraint(parser, element)) hasConstraint = true;
	// `PROFILE readonly` is a profile of the name `readonly`.
	const isProfile = name.toUpperCase() === "PROFILE" && !element.value && !element.min && !element.max && element.writability === "const";
	return hasConstraint && !isProfile ? element : undefined;
}

function parseProfileWord(parser: Parser, inherit: boolean): boolean {
	if (parser.keyword(PROFILE, false)) return true;
	if (!inherit || !parser.keyword(INHERIT)) return false;
	parser.keyword(PROFILE, false);
	return true;
}

const profileElementsRule = (inherit: boolean): Rule<SettingsProfileElement[]> =>
	rule("SettingsProfileElements", (parser) => {
		if (parser.keyword(NONE)) return [];
		let behindProfile = false;
		const element = (parser: Parser): SettingsProfileElement | undefined => {
			const setting = attempt(parser, () => parseSetting(parser));
			behindProfile = !setting && (parseProfileWord(parser, inherit) || behindProfile);
			if (!behindProfile) return setting;
			const parentProfile = parseNameOrString(parser);
			return parentProfile === undefined ? undefined : { parentProfile, ...(inherit && { inherit }) };
		};
		return parseMany(parser, element, undefined, false);
	});
const profileElements = profileElementsRule(false);
const inheritedElements = profileElementsRule(true);

/** Reads `SETTINGS …`, which can stand there more than once. */
const settingsClause = (parser: Parser, node: { settings?: SettingsProfileElement[] }, elements: typeof profileElements) => () => {
	const more = parser.keyword(SETTINGS) ? elements(parser) : undefined;
	if (more) (node.settings ??= []).push(...more);
	return more !== undefined;
};

// Users

const NOT_IDENTIFIED = keyword("NOT IDENTIFIED");
const IDENTIFIED = keyword("IDENTIFIED");
const WITH = keyword("WITH");
const BY = keyword("BY");
const SERVER = keyword("SERVER");
const REALM = keyword("REALM");
const authenticationMethods = [
	[keyword("NO_PASSWORD"), "no_password"],
	[keyword("PLAINTEXT_PASSWORD"), "plaintext_password"],
	[keyword("SHA256_PASSWORD"), "sha256_password"],
	[keyword("DOUBLE_SHA1_PASSWORD"), "double_sha1_password"],
	[keyword("LDAP"), "ldap"],
	[keyword("KERBEROS"), "kerberos"],
	[keyword("SHA256_HASH"), "sha256_password", true],
	[keyword("DOUBLE_SHA1_HASH"), "double_sha1_password", true],
] as const satisfies readonly (readonly [Keyword, Authentication["type"], boolean?])[];

const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join("");

function hashPassword(type: Authentication["type"], password: string): string {
	const bytes = stringToBytes(password);
	return toHex(type === "sha256_password" ? digest(sha256, bytes) : digest(sha1, digest(sha1, bytes)));
}

function checkHash(type: Authentication["type"], hash: string): string {
	if (!/^([0-9a-fA-F]{2})*$/.test(hash)) {
		throw new DbError("BAD_ARGUMENTS", "Cannot read password hash in hex, check for valid characters [0-9a-fA-F] and length");
	}
	const needed = type === "sha256_password" ? 32 : 20;
	if (hash.length !== needed * 2) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`Password hash for the '${type.toUpperCase()}' authentication type has length ${hash.length / 2} but must be exactly ${needed} bytes.`,
		);
	}
	return hash.toUpperCase();
}

function parseAuthentication(parser: Parser): Authentication | undefined {
	if (parser.keyword(NOT_IDENTIFIED)) return { type: "no_password" };
	if (!parser.keyword(IDENTIFIED)) return undefined;
	let type: Authentication["type"] = "sha256_password";
	let isHash = false;
	if (parser.keyword(WITH)) {
		const method = authenticationMethods.find(([word]) => parser.keyword(word));
		if (!method) return undefined;
		type = method[1];
		isHash = method.length === 3;
	}
	if (type === "no_password") return { type };
	if (type === "kerberos" && !parser.keyword(REALM)) return { type };
	if (type !== "kerberos" && !parser.keyword(type === "ldap" ? SERVER : BY)) return undefined;
	const text = stringRule(parser);
	if (text === undefined) return undefined;
	if (type === "kerberos") return { type, realm: text };
	if (type === "ldap") return { type, server: text };
	if (type === "plaintext_password") return { type, password: text };
	return { type, hash: isHash ? checkHash(type, text) : hashPassword(type, text) };
}

const HOST = keyword("HOST");
const LOCAL = keyword("LOCAL");
const ADD = keyword("ADD");
const DROP = keyword("DROP");
const strings = list(stringRule, (parser) => parser.token(Token.Comma, false), false);
const hostKinds = [
	[keyword("REGEXP"), addHostRegexp],
	[keyword("NAME"), addHostName],
	[keyword("IP"), addSubnet],
	[keyword("LIKE"), addHostPattern],
] as const;

/** Reads what stands behind `HOST`. */
function parseHosts(parser: Parser): AllowedHosts | undefined {
	const hosts = noHosts();
	const host = (parser: Parser): true | undefined => {
		if (parser.keyword(NONE)) return true;
		if (parser.keyword(ANY)) hosts.any = true;
		else if (parser.keyword(LOCAL)) hosts.local = true;
		else {
			const add = hostKinds.find(([word]) => parser.keyword(word))?.[1];
			const texts = add && strings(parser);
			if (!texts) return undefined;
			for (const text of texts) add(hosts, text);
		}
		return true;
	};
	return parseMany(parser, host, undefined, false) && hosts;
}

const DEFAULT_ROLE = keyword("DEFAULT ROLE");
const DEFAULT_DATABASE = keyword("DEFAULT DATABASE");
const GRANTEES = keyword("GRANTEES");
const defaultRoles = rolesOrUsersRule({ all: true });
const grantees = rolesOrUsersRule({ any: true, currentUser: true });
const databaseOrNoneRule: Rule<{ name: string | null }> = rule("DatabaseOrNone", (parser) => {
	if (parser.keyword(NONE)) return { name: null };
	const name = parseNameOrString(parser);
	return name === undefined ? undefined : { name };
});

export const createUserRule: Rule<CreateUserQuery> = rule("CREATE USER or ALTER USER query", (parser) => {
	const head = parseHead(parser, ["USER"]);
	const names = head && userNamesRule(parser);
	if (!names) return undefined;
	const node: CreateUserQuery = { kind: "create_user", ...head, names };
	const hostsClause = (key: "hosts" | "addHosts" | "dropHosts", prefix?: Keyword) => () => {
		if ((prefix && (!node.alter || !parser.keyword(prefix))) || !parser.keyword(HOST)) return false;
		const more = parseHosts(parser);
		if (more) addHosts((node[key] ??= noHosts()), more);
		return more !== undefined;
	};
	/** Reads a clause that can be there only once. */
	const once =
		<K extends "auth" | "defaultRoles" | "grantees">(key: K, parse: () => CreateUserQuery[K] | undefined) =>
		() => {
			if (node[key]) return false;
			const value = parse();
			if (value) node[key] = value;
			return value !== undefined;
		};
	parseWhileAny(parser, [
		once("auth", () => parseAuthentication(parser)),
		hostsClause("hosts"),
		settingsClause(parser, node, profileElements),
		once("defaultRoles", () => (parser.keyword(DEFAULT_ROLE) ? defaultRoles(parser) : undefined)),
		once("grantees", () => (parser.keyword(GRANTEES) ? grantees(parser) : undefined)),
		() => {
			const database = node.defaultDatabase === undefined && parser.keyword(DEFAULT_DATABASE) ? databaseOrNoneRule(parser) : undefined;
			if (database) node.defaultDatabase = database.name;
			return database !== undefined;
		},
		renameClause(parser, node, parseRoleName),
		hostsClause("addHosts", ADD),
		hostsClause("dropHosts", DROP),
	]);
	const withHosts = () => names.map((name) => ({ name: userNameText(name) }));
	if (node.alter) node.names = withHosts();
	else if (!node.hosts && names[0]!.host !== undefined && names.every(({ host }) => host === names[0]!.host)) {
		node.hosts = noHosts();
		addHostPattern(node.hosts, names[0]!.host);
		node.names = withHosts();
	}
	return node;
});

// Roles and settings profiles

export const createRoleRule: Rule<CreateRoleQuery> = rule("CREATE ROLE or ALTER ROLE query", (parser) => {
	const head = parseHead(parser, ["ROLE"]);
	const names = head && parseRoleNames(parser);
	if (!names) return undefined;
	const node: CreateRoleQuery = { kind: "create_role", ...head, names };
	parseWhileAny(parser, [renameClause(parser, node, parseRoleName), settingsClause(parser, node, profileElements)]);
	return node;
});

export const createSettingsProfileRule: Rule<CreateSettingsProfileQuery> = rule(
	"CREATE SETTINGS PROFILE or ALTER SETTINGS PROFILE query",
	(parser) => {
		const head = parseHead(parser, ["SETTINGS PROFILE", "PROFILE"], false);
		const names = head && parseNamesOrStrings(parser);
		if (!names) return undefined;
		const node: CreateSettingsProfileQuery = { kind: "create_settings_profile", ...head, names };
		parseWhileAny(parser, [renameClause(parser, node, parseNameOrString), settingsClause(parser, node, inheritedElements)]);
		const roles = parseToRoles(parser);
		if (roles) node.roles = roles;
		return node;
	},
);

// Quotas

const NOT_KEYED = keyword("NOT KEYED");
const KEY_BY = keyword("KEY BY");
const KEYED_BY = keyword("KEYED BY");
const keyTypes = [
	"none",
	"user_name",
	"ip_address",
	"forwarded_ip_address",
	"client_key",
	"client_key_or_user_name",
	"client_key_or_ip_address",
];

function parseKeyType(parser: Parser): string | undefined {
	if (parser.keyword(NOT_KEYED)) return "none";
	const names = parser.keyword(KEY_BY) || parser.keyword(KEYED_BY) ? parseNamesOrStrings(parser) : undefined;
	if (!names) return undefined;
	const name = names.join("_or_").toLowerCase().replaceAll(" ", "_");
	if (keyTypes.includes(name)) return name;
	throw syntaxError(
		`Quota cannot be keyed by '${name}'. Expected one of the following identifiers: ${keyTypes.map((type) => `'${type}'`).join(", ")}`,
	);
}

/** What a quota can limit, in the order in which it is printed. */
export const quotaResources = [
	"queries",
	"query_selects",
	"query_inserts",
	"errors",
	"result_rows",
	"result_bytes",
	"read_rows",
	"read_bytes",
	"execution_time",
	"written_bytes",
];
const resourceWords = quotaResources.map((name) => [name, keyword(name.toUpperCase().replaceAll("_", " "))] as const);

const FOR = keyword("FOR");
const RANDOMIZED = keyword("RANDOMIZED");
const INTERVAL = keyword("INTERVAL");
const NO_LIMITS = keyword("NO LIMITS");
const TRACKING_ONLY = keyword("TRACKING ONLY");

/** The average length of a unit in seconds; units that are shorter than a second have none. */
const averageSeconds: Readonly<Partial<Record<IntervalUnit, number>>> = {
	second: 1,
	minute: 60,
	hour: 3600,
	day: 86400,
	week: 604800,
	month: 2629746,
	quarter: 7889238,
	year: 31556952,
};

function parseNumber(parser: Parser): number | undefined {
	const number = numberRule(parser)?.value;
	return number && "value" in number ? Number(number.value) : undefined;
}

/** Reads `MAX queries = 5, errors 3` or `queries MAX 5`. */
function parseLimits(parser: Parser): Record<string, number> | undefined {
	const limits: Record<string, number> = {};
	let hasPrefix = false;
	const limit = (parser: Parser): true | undefined => {
		if (parser.keyword(MAX)) hasPrefix = true;
		let resource = resourceWords.find(([, word]) => parser.keyword(word))?.[0];
		if (resource === undefined) {
			const name = nameRule(parser);
			if (name === undefined || !quotaResources.includes(name)) return undefined;
			resource = name;
		}
		if (hasPrefix) parser.token(Token.Equals);
		else if (!parser.keyword(MAX)) return undefined;
		const value = parseNumber(parser);
		if (value === undefined) return undefined;
		limits[resource] = resource === "execution_time" ? value : Math.trunc(value);
		return true;
	};
	return parseMany(parser, limit, undefined, false) && limits;
}

function parseQuotaInterval(parser: Parser): QuotaLimits | undefined {
	if (!parser.keyword(FOR)) return undefined;
	const randomized = parser.keyword(RANDOMIZED);
	parser.keyword(INTERVAL);
	const count = parseNumber(parser);
	const unit = count === undefined ? undefined : parseIntervalKind(parser);
	if (!unit) return undefined;
	const node: QuotaLimits = { ...(randomized && { randomized }), seconds: Math.trunc(count! * (averageSeconds[unit] ?? 0)), max: {} };
	if (parser.keyword(NO_LIMITS)) return { ...node, drop: true };
	if (parser.keyword(TRACKING_ONLY)) return node;
	const max = parseLimits(parser);
	return max && { ...node, max };
}

export const createQuotaRule: Rule<CreateQuotaQuery> = rule("CREATE QUOTA or ALTER QUOTA query", (parser) => {
	const head = parseHead(parser, ["QUOTA"]);
	const names = head && parseNamesOrStrings(parser);
	if (!names) return undefined;
	const node: CreateQuotaQuery = { kind: "create_quota", ...head, names, limits: [] };
	parseWhileAny(parser, [
		renameClause(parser, node, parseNameOrString),
		() => {
			const keyType = node.keyType === undefined ? parseKeyType(parser) : undefined;
			if (keyType !== undefined) node.keyType = keyType;
			return keyType !== undefined;
		},
		() => {
			const limits = parseMany(parser, parseQuotaInterval, undefined, false);
			if (limits) node.limits = limits;
			return limits !== undefined;
		},
	]);
	const roles = parseToRoles(parser);
	if (roles) node.roles = roles;
	return node;
});

// Row policies

const AS = keyword("AS");
const RESTRICTIVE = keyword("RESTRICTIVE");
const PERMISSIVE = keyword("PERMISSIVE");
const ALL = keyword("ALL");
const SELECT = keyword("SELECT");
const USING = keyword("USING");
const WITH_CHECK = keyword("WITH CHECK");

/** Reads the condition of a policy; `null` for `NONE`. */
function parseFilter(parser: Parser): { filter: Expression | null } | undefined {
	if (parser.keyword(NONE)) return { filter: null };
	const filter = expressionRule(parser);
	return filter && { filter };
}

/** Reads `FOR SELECT USING …`. Conditions behind `WITH CHECK` are for statements that policies do not have yet. */
function parseForClause(parser: Parser): (Expression | null)[] | undefined {
	if (parser.keyword(FOR)) {
		const command = (parser: Parser): true | undefined => parser.keyword(ALL) || parser.keyword(SELECT) || undefined;
		if (!parseMany(parser, command, undefined, false)) return undefined;
	}
	const using = parser.keyword(USING);
	const found = using ? parseFilter(parser) : undefined;
	if (using && !found) return undefined;
	const hasCheck = parser.keyword(WITH_CHECK);
	if (hasCheck && !parseFilter(parser)) return undefined;
	if (!found && !hasCheck) return undefined;
	return found ? [found.filter] : [];
}

export const createRowPolicyRule: Rule<CreateRowPolicyQuery> = rule("CREATE ROW POLICY or ALTER ROW POLICY query", (parser) => {
	const head = parseHead(parser, ["POLICY", "ROW POLICY"], false);
	const names = head && rowPolicyNamesRule(parser);
	if (!names) return undefined;
	const node: CreateRowPolicyQuery = { kind: "create_row_policy", ...head, names, filters: [] };
	parseWhileAny(parser, [
		renameClause(parser, node, parseNameOrString),
		() => {
			if (node.restrictive !== undefined || !parser.keyword(AS)) return false;
			const restrictive = parser.keyword(RESTRICTIVE);
			if (!restrictive && !parser.keyword(PERMISSIVE)) return false;
			node.restrictive = restrictive;
			return true;
		},
		() => {
			const filters = parseMany(parser, parseForClause, undefined, false);
			if (filters) node.filters.push(...filters.flat());
			return filters !== undefined;
		},
	]);
	const roles = parseToRoles(parser);
	if (roles) node.roles = roles;
	return node;
});
