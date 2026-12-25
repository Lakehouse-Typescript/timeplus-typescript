import { DbError } from "../common/errors.ts";
import { accessFlags, accessNames, grantable } from "./access-types.ts";
import type {
	AccessEntity,
	AccessPlace,
	AccessRight,
	DropAccessEntityQuery,
	GrantQuery,
	RolesOrUsers,
	RowPolicyName,
	SetRoleQuery,
	ShowAccessEntitiesQuery,
	ShowCreateAccessEntityQuery,
	ShowGrantsQuery,
	TableName,
} from "./ast.ts";
import { nameRule, parsePlainTableName } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { parseNameOrString } from "./objects.ts";
import { attempt, describe, keyword, list, type Parser, parseMany, type Rule, rule } from "./parser.ts";
import { syntaxError } from "./syntax-error.ts";

/** Statements on users, roles and rights; `CREATE` of users and the like is in access-entities.ts. */

const ON = keyword("ON");
const TO = keyword("TO");
const FROM = keyword("FROM");
const ALL = keyword("ALL");
const ANY = keyword("ANY");
const NONE = keyword("NONE");
const EXCEPT = keyword("EXCEPT");
const IF_EXISTS = keyword("IF EXISTS");
const SHOW = keyword("SHOW");
const DROP = keyword("DROP");

// Names

export interface UserName {
	name: string;
	host?: string;
}

/** `name` or `name@host`; the host `%` is every host. */
const userNameRule: Rule<UserName> = rule("UserNameWithHost", (parser) => parseUserName(parser));

function parseUserName(parser: Parser): UserName | undefined {
	const start = parser.pos;
	const name = parseNameOrString(parser);
	if (name === undefined) return undefined;
	if (!parser.token(Token.At)) return { name };
	const host = parseNameOrString(parser)?.trim();
	if (host === undefined) parser.pos = start;
	return host === undefined ? undefined : { name, ...(host !== "%" && host !== "" && { host }) };
}

export const userNamesRule: Rule<UserName[]> = rule("UserNamesWithHost", (parser) => parseMany(parser, parseUserName, undefined, false));

export const userNameText = ({ name, host }: UserName): string => (host === undefined ? name : `${name}@${host}`);

/** Roles are written as users are. */
export const parseRoleName = (parser: Parser): string | undefined => {
	const name = userNameRule(parser);
	return name && userNameText(name);
};
export const parseRoleNames = (parser: Parser): string[] | undefined => userNamesRule(parser)?.map(userNameText);

export const parseNamesOrStrings = (parser: Parser, hint = true): string[] | undefined =>
	parseMany(parser, (parser) => parseNameOrString(parser, hint), undefined, false);

const currentUserTags = [keyword("CURRENT_USER"), keyword("current_user")];

/** `CURRENT_USER` and `current_user()` */
const parseCurrentUser = (parser: Parser): true | undefined =>
	attempt(parser, () => {
		if (!currentUserTags.some((tag) => parser.keyword(tag))) return undefined;
		return !parser.token(Token.OpeningRoundBracket) || parser.token(Token.ClosingRoundBracket) || undefined;
	});

// Sets of users and roles

/** What a set can have besides names. */
interface SetOptions {
	all?: boolean;
	any?: boolean;
	currentUser?: boolean;
}

function parseSet(parser: Parser, options: SetOptions): Pick<RolesOrUsers, "all" | "names" | "currentUser"> | undefined {
	const set: Pick<RolesOrUsers, "all" | "names" | "currentUser"> = { names: [] };
	const element = (parser: Parser): true | undefined => {
		if (parser.keyword(NONE)) return true;
		if ((options.all && parser.keyword(ALL)) || (options.any && parser.keyword(ANY))) {
			set.all = true;
			return true;
		}
		if (options.currentUser && parseCurrentUser(parser)) {
			set.currentUser = true;
			return true;
		}
		const name = parseRoleName(parser);
		if (name !== undefined) set.names.push(name);
		return name === undefined ? undefined : true;
	};
	return parseMany(parser, element, undefined, false) && set;
}

export const rolesOrUsersRule = (options: SetOptions): Rule<RolesOrUsers> =>
	rule("RolesOrUsersSet", (parser) => {
		const set = parseSet(parser, options);
		if (!set) return undefined;
		const except = attempt(parser, () => (parser.keyword(EXCEPT) ? parseSet(parser, { currentUser: options.currentUser }) : undefined));
		return {
			...set,
			names: set.all ? [] : set.names,
			...(set.all && options.any && !options.all && { any: true }),
			exceptNames: except?.names ?? [],
			...(except?.currentUser && { exceptCurrentUser: true }),
		};
	});

const rolesOrAll = rolesOrUsersRule({ all: true });
const roles = rolesOrUsersRule({});
const users = rolesOrUsersRule({ currentUser: true });
const allOrAnyone = rolesOrUsersRule({ all: true, currentUser: true });

/** Reads `TO …` with users and roles. */
export const parseToRoles = (parser: Parser): RolesOrUsers | undefined =>
	attempt(parser, () => (parser.keyword(TO) ? allOrAnyone(parser) : undefined));

const SET_ROLE_DEFAULT = keyword("SET ROLE DEFAULT");
const SET_ROLE = keyword("SET ROLE");
const SET_DEFAULT_ROLE = keyword("SET DEFAULT ROLE");

export const setRoleRule: Rule<SetRoleQuery> = rule("SET ROLE or SET DEFAULT ROLE query", (parser) => {
	if (parser.keyword(SET_ROLE_DEFAULT)) return { kind: "set_role", type: "set_role_default" };
	const type = parser.keyword(SET_ROLE) ? "set_role" : "set_default_role";
	if (type === "set_default_role" && !parser.keyword(SET_DEFAULT_ROLE)) return undefined;
	const roles = rolesOrAll(parser);
	if (!roles || type === "set_role") return roles && { kind: "set_role", type, roles };
	const to = parser.keyword(TO) ? users(parser) : undefined;
	return to && { kind: "set_role", type, roles, to };
});

// GRANT and REVOKE

/** Reads `*.*`, `*`, `database.*`, `database.table` or `table`. */
function parsePlace(parser: Parser): AccessPlace | undefined {
	const start = parser.pos;
	if (parser.token(Token.Asterisk)) {
		const end = parser.pos;
		if (parser.token(Token.Dot) && parser.token(Token.Asterisk)) return { anyDatabase: true };
		parser.pos = end;
		return {};
	}
	const first = nameRule(parser);
	if (first === undefined) {
		parser.pos = start;
		return undefined;
	}
	const end = parser.pos;
	if (parser.token(Token.Dot)) {
		if (parser.token(Token.Asterisk)) return { database: first };
		const second = nameRule(parser);
		if (second !== undefined) return { database: first, table: second };
	}
	parser.pos = end;
	return { table: first };
}

const accessType = describe("access type");
const wordsBehindAccess = ["on", "to", "from"];

/** Reads all words up to `ON`, `TO` or `FROM` as the name of a right. */
function parseAccessFlags(parser: Parser): bigint | undefined {
	parser.expect(accessType);
	const words: string[] = [];
	while (parser.type === Token.BareWord && !wordsBehindAccess.includes(parser.text.toLowerCase())) {
		words.push(parser.text);
		parser.pos++;
	}
	return words.length === 0 ? undefined : accessFlags(words.join(" "));
}

const columnNames = list(nameRule, (parser) => parser.token(Token.Comma, false), false);

/** Reads `SELECT(a, b), INSERT ON database.table`. */
function parseRightsOnPlace(parser: Parser): AccessRight[] | undefined {
	const start = parser.pos;
	const rights = parseMany(
		parser,
		(parser): AccessRight | undefined => {
			const start = parser.pos;
			const flags = parseAccessFlags(parser);
			if (flags === undefined) parser.pos = start;
			if (flags === undefined) return undefined;
			const columns = attempt(parser, () => {
				const names = parser.token(Token.OpeningRoundBracket) ? columnNames(parser) : undefined;
				return names && parser.token(Token.ClosingRoundBracket) ? names : undefined;
			});
			return { flags, ...(columns && { columns }) };
		},
		undefined,
		false,
	);
	const place = rights && parser.keyword(ON) ? parsePlace(parser) : undefined;
	if (!place) parser.pos = start;
	return place && rights!.map((right) => ({ ...right, ...place }));
}

/** Leaves out the rights that cannot be granted on the place where they are. */
function onlyGrantable(rights: AccessRight[]): AccessRight[] {
	return rights.flatMap((right) => {
		if (right.flags === 0n) return [];
		let level: keyof typeof grantable = "table";
		if (right.columns) level = "column";
		else if (right.anyDatabase) level = "global";
		else if (right.table === undefined) level = "database";
		const flags = right.flags & grantable[level];
		if (flags !== 0n) return [{ ...right, flags }];
		const where = level === "table" ? "stream" : level;
		throw new DbError("INVALID_GRANT", `${accessNames(right.flags).join(", ")} cannot be granted on the ${where} level`);
	});
}

const REVOKE = keyword("REVOKE");
const GRANT = keyword("GRANT");
const GRANT_OPTION_FOR = keyword("GRANT OPTION FOR");
const ADMIN_OPTION_FOR = keyword("ADMIN OPTION FOR");
const WITH_GRANT_OPTION = keyword("WITH GRANT OPTION");
const WITH_ADMIN_OPTION = keyword("WITH ADMIN OPTION");
const WITH_REPLACE_OPTION = keyword("WITH REPLACE OPTION");

export const grantRule: Rule<GrantQuery> = rule("GRANT or REVOKE query", (parser) => {
	const isRevoke = parser.keyword(REVOKE);
	if (!isRevoke && !parser.keyword(GRANT)) return undefined;
	let grantOption = isRevoke && parser.keyword(GRANT_OPTION_FOR);
	let adminOption = isRevoke && !grantOption && parser.keyword(ADMIN_OPTION_FOR);
	const rights = parseMany(parser, parseRightsOnPlace, undefined, false)?.flat();
	const granted = rights ? undefined : (isRevoke ? rolesOrAll : roles)(parser);
	if (!rights && !granted) return undefined;
	const grantees = parser.keyword(isRevoke ? FROM : TO) ? (isRevoke ? allOrAnyone : users)(parser) : undefined;
	if (!grantees) return undefined;
	if (!isRevoke) {
		grantOption = parser.keyword(WITH_GRANT_OPTION);
		adminOption = !grantOption && parser.keyword(WITH_ADMIN_OPTION);
	}
	const replace = !isRevoke && parser.keyword(WITH_REPLACE_OPTION);
	if (grantOption && granted) throw syntaxError("GRANT OPTION should be specified for access types");
	if (adminOption && rights?.some(({ flags }) => flags !== 0n)) throw syntaxError("ADMIN OPTION should be specified for roles");
	return {
		kind: isRevoke ? "revoke" : "grant",
		...(grantOption && { grantOption }),
		...(adminOption && { adminOption }),
		...(replace && { replace }),
		rights: isRevoke ? (rights ?? []) : onlyGrantable(rights ?? []),
		...(granted && { roles: granted }),
		grantees,
	};
});

const SHOW_GRANTS = keyword("SHOW GRANTS");
const FOR = keyword("FOR");

export const showGrantsRule: Rule<ShowGrantsQuery> = rule("SHOW GRANTS query", (parser) => {
	if (!parser.keyword(SHOW_GRANTS)) return undefined;
	if (!parser.keyword(FOR)) return { kind: "show_grants", for: { names: [], currentUser: true, exceptNames: [] } };
	const whom = allOrAnyone(parser);
	return whom && { kind: "show_grants", for: whom };
});

// Entities: users, roles, profiles, policies, quotas

const entityNames = [
	["user", "USER", "USERS"],
	["role", "ROLE", "ROLES"],
	["settings_profile", "SETTINGS PROFILE", "SETTINGS PROFILES"],
	["row_policy", "ROW POLICY", "ROW POLICIES"],
	["quota", "QUOTA", "QUOTAS"],
] as const;

/** `ROW POLICY` can also be written as `POLICY`. */
const wordsOf = (name: string) => [name, ...(name.includes(" ") ? [name.slice(name.indexOf(" ") + 1)] : [])].map(keyword);
const singular = entityNames.map(([entity, name]) => [entity, wordsOf(name)] as const);
const plural = entityNames.map(([entity, , names]) => [entity, wordsOf(names)] as const);

/** `quietLong` leaves out hints on the entities whose name has two words. */
const parseEntity = (parser: Parser, kinds: typeof singular, quietLong: boolean): AccessEntity | undefined =>
	kinds.find(([, words]) => words.some((word) => parser.keyword(word, !quietLong || words.length === 1)))?.[0];

/** Reads `name, name ON database.table, …`. */
function parsePolicies(parser: Parser, severalNames: boolean, severalTables: boolean): RowPolicyName[] | undefined {
	const start = parser.pos;
	const onlyOne = (name: string | undefined) => (name === undefined ? undefined : [name]);
	const names = severalNames ? parseNamesOrStrings(parser) : onlyOne(parseNameOrString(parser));
	let tables: TableName[] | undefined;
	if (names && parser.keyword(ON)) {
		if (severalTables && names.length === 1) tables = parseMany(parser, (parser) => parsePlainTableName(parser), undefined, false);
		else {
			const table = parsePlainTableName(parser);
			tables = table && [table];
		}
	}
	if (!tables) parser.pos = start;
	return tables && names!.flatMap((name) => tables.map((table) => ({ name, ...table })));
}

export const rowPolicyNamesRule: Rule<RowPolicyName[]> = rule("SettingsProfileElements", (parser) => {
	const all: RowPolicyName[] = [];
	let lastCount = 1;
	const next = (parser: Parser): true | undefined => {
		// With several names or tables in front of or behind `ON` no other part can follow.
		if (lastCount !== 1) return undefined;
		const more = parsePolicies(parser, all.length === 0, all.length === 0);
		if (!more) return undefined;
		lastCount = more.length;
		all.push(...more);
		return true;
	};
	return parseMany(parser, next, undefined, false) && all;
});

export const dropAccessEntityRule: Rule<DropAccessEntityQuery> = rule("DROP access entity query", (parser) => {
	const entity = parser.keyword(DROP) ? parseEntity(parser, singular, true) : undefined;
	if (!entity) return undefined;
	const node: DropAccessEntityQuery = {
		kind: "drop_access_entity",
		entity,
		...(parser.keyword(IF_EXISTS) && { ifExists: true }),
		names: [],
	};
	if (entity === "row_policy") {
		const rowPolicies = rowPolicyNamesRule(parser);
		return rowPolicies && { ...node, rowPolicies };
	}
	const names = entity === "user" || entity === "role" ? parseRoleNames(parser) : parseNamesOrStrings(parser);
	return names && { ...node, names };
});

const parseOnPlace = (parser: Parser): AccessPlace | undefined =>
	attempt(parser, () => (parser.keyword(ON) ? parsePlace(parser) : undefined));

const CURRENT_ROLES = keyword("CURRENT ROLES");
const ENABLED_ROLES = keyword("ENABLED ROLES");
const CURRENT_QUOTA = keyword("CURRENT QUOTA");
const QUOTA = keyword("QUOTA");

export const showAccessEntitiesRule: Rule<ShowAccessEntitiesQuery> = rule("ShowAccessEntitiesQuery", (parser) => {
	if (!parser.keyword(SHOW)) return undefined;
	const kind = "show_access_entities";
	const entity = parseEntity(parser, plural, true);
	if (!entity) {
		if (parser.keyword(CURRENT_ROLES)) return { kind, entity: "role", only: "current" };
		if (parser.keyword(ENABLED_ROLES)) return { kind, entity: "role", only: "enabled" };
		if (parser.keyword(CURRENT_QUOTA) || parser.keyword(QUOTA)) return { kind, entity: "quota", only: "current" };
		return undefined;
	}
	const node: ShowAccessEntitiesQuery = { kind, entity, all: true };
	if (entity !== "row_policy") return node;
	const on = parseOnPlace(parser);
	const shortName = on ? undefined : parseNameOrString(parser);
	return { ...node, ...(on && !on.anyDatabase && { on }), ...(shortName !== undefined && { shortName }) };
});

const SHOW_CREATE = keyword("SHOW CREATE");

/** Reads which entities are shown; `undefined` if there are none. */
function parseShownEntities(parser: Parser, entity: AccessEntity): Partial<ShowCreateAccessEntityQuery> | undefined {
	if (entity === "row_policy") {
		const rowPolicies = rowPolicyNamesRule(parser, false);
		if (rowPolicies) return { rowPolicies };
		const on = parseOnPlace(parser);
		if (on) return on.anyDatabase ? { all: true } : { on };
		const shortName = parseNameOrString(parser, false);
		return shortName === undefined ? undefined : { shortName };
	}
	if (entity === "user" && parseCurrentUser(parser)) return { current: true };
	const isRole = entity === "user" || entity === "role";
	const names = isRole ? parseRoleNames(parser) : parseNamesOrStrings(parser, entity !== "settings_profile");
	return names && { names };
}

export const showCreateAccessEntityRule: Rule<ShowCreateAccessEntityQuery> = rule("SHOW CREATE QUOTA query", (parser) => {
	if (!parser.keyword(SHOW_CREATE)) return undefined;
	const one = parseEntity(parser, singular, false);
	const entity = one ?? parseEntity(parser, plural, false);
	if (!entity) return undefined;
	let shown = parseShownEntities(parser, entity);
	if (!shown) {
		if (!one) shown = { all: true };
		else if (entity === "user" || entity === "quota") shown = { current: true };
		else return undefined;
	}
	return { kind: "show_create_access_entity", entity, names: [], ...shown };
});
