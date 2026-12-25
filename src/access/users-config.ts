import { encodeUtf8, stringToBytes } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { digest, md5 } from "../common/hash/digest.ts";
import { randomUuid } from "../common/uuid.ts";
import { quotaResources } from "../parser/access-entities.ts";
import { addHostName, addHostRegexp, addSubnet, noHosts } from "../parser/access-hosts.ts";
import { accessRights } from "../parser/access-types.ts";
import type { AllowedHosts, Authentication, QuotaLimits } from "../parser/ast.ts";
import type { Configuration } from "../server/config/node.ts";
import {
	type Entity,
	type EntityType,
	grantRole,
	newProfile,
	newQuota,
	newRole,
	newRowPolicy,
	newUser,
	nobody,
	type Quota,
	type RowPolicy,
	type SettingsElement,
	type SettingsProfile,
	setOf,
	type User,
	type Writability,
} from "./entities.ts";
import { AccessRights, rightFlags } from "./rights.ts";
import { checkSettingName, type SettingOptions, valueAfter } from "./setting-limits.ts";
import { AccessStorage } from "./storage.ts";

/** The users, profiles and quotas that a configuration has. Statements cannot change them. */

export interface UsersConfigOptions extends SettingOptions {
	readonly allowsNoPassword: boolean;
	readonly allowsPlainPassword: boolean;
	/** Whether tables with a policy for some users can be read by the others. */
	readonly othersReadRows: boolean;
}

const typeLetters: Readonly<Record<EntityType, string>> = { user: "U", role: "R", settings_profile: "S", row_policy: "P", quota: "Q" };

/** The id of an entity of the configuration, which is always the same. */
function idFor(type: EntityType, name: string): string {
	const hash = digest(md5, stringToBytes(`${name}${typeLetters[type]}USRSXML`));
	const hex = Array.from([...hash.slice(0, 8).reverse(), ...hash.slice(8).reverse()], (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
	return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** Whether a key is `name`, `name[1]` and so on. */
const isNamed = (key: string, name: string) => key === name || key.startsWith(`${name}[`);

/** Texts of the configuration as byte strings. */
const textAt = (config: Configuration, path: string): string => encodeUtf8(config.string(path));
const textsIn = (config: Configuration, path: string): string[] | undefined =>
	config.has(path) ? config.keys(path).map((key) => textAt(config, `${path}.${key}`)) : undefined;

const passwordKeys = ["no_password", "password", "password_sha256_hex", "password_double_sha1_hex", "ldap", "kerberos"];

function readAuthentication(config: Configuration, name: string, options: UsersConfigOptions): Authentication {
	const path = `users.${name}`;
	const given = passwordKeys.filter((key) => config.has(`${path}.${key}`));
	const refuse = (text: string) => new DbError("BAD_ARGUMENTS", text);
	if (given.length > 1) {
		throw refuse(
			"More than one field of 'password', 'password_sha256_hex', 'password_double_sha1_hex', 'no_password', 'ldap', 'kerberos', " +
				`'ssl_certificates' are used to specify authentication info for user ${name}. Must be only one of them.`,
		);
	}
	const notAllowed = (type: string) =>
		refuse(`Authentication type ${type.toUpperCase()} is not allowed, check the setting allow_${type} in the server configuration`);
	switch (given[0]) {
		case "no_password":
			if (!options.allowsNoPassword) throw notAllowed("no_password");
			return { type: "no_password" };
		case "password":
			if (!options.allowsPlainPassword) throw notAllowed("plaintext_password");
			return { type: "plaintext_password", password: textAt(config, `${path}.password`) };
		case "password_sha256_hex":
			return { type: "sha256_password", hash: readHash(config.string(`${path}.password_sha256_hex`), 32) };
		case "password_double_sha1_hex":
			return { type: "double_sha1_password", hash: readHash(config.string(`${path}.password_double_sha1_hex`), 20) };
		case "ldap": {
			if (!config.has(`${path}.ldap.server`)) {
				throw refuse(`Missing mandatory 'server' in 'ldap', with LDAP server name, for user ${name}.`);
			}
			const server = textAt(config, `${path}.ldap.server`);
			if (server === "") throw refuse(`LDAP server name cannot be empty for user ${name}.`);
			return { type: "ldap", server };
		}
		case "kerberos":
			return { type: "kerberos", realm: textAt(config, `${path}.kerberos.realm`) };
		default:
			throw refuse(
				"Either 'password' or 'password_sha256_hex' or 'password_double_sha1_hex' or 'no_password' or 'ldap' or 'kerberos' " +
					`or 'ssl_certificates' must be specified for user ${name}.`,
			);
	}
}

function readHash(text: string, length: number): string {
	if (/^([\da-f]{2})*$/i.test(text) && text.length === length * 2) return text.toUpperCase();
	if (/^([\da-f]{2})*$/i.test(text)) {
		const type = length === 32 ? "SHA256_PASSWORD" : "DOUBLE_SHA1_PASSWORD";
		throw new DbError(
			"BAD_ARGUMENTS",
			`Password hash for the '${type}' authentication type has length ${text.length / 2} but must be exactly ${length} bytes.`,
		);
	}
	throw new DbError("BAD_ARGUMENTS", "Cannot read password hash in hex, check for valid characters [0-9a-fA-F] and length");
}

function readHosts(config: Configuration, path: string): AllowedHosts {
	const hosts = noHosts();
	for (const key of config.keys(path)) {
		const value = textAt(config, `${path}.${key}`);
		if (key.startsWith("ip")) addSubnet(hosts, value);
		else if (key.startsWith("host_regexp")) addHostRegexp(hosts, value);
		else if (key.startsWith("host")) addHostName(hosts, value);
		else throw new DbError("UNKNOWN_ADDRESS_PATTERN_TYPE", `Unknown address pattern type: ${key}`);
	}
	return hosts;
}

const allRights = rightFlags("ALL");
/** Dictionaries that do not belong to a database have rights as if they did. */
const noDatabase = "<no_database>";
const rightsOn = (what: string) => rightFlags(...accessRights.filter(([, target]) => target === what).map(([name]) => name));
const globalRights = rightsOn("global");
const dictionaryRights = rightsOn("dictionary");

/** By default a user may do everything and use all databases. */
function readRights(config: Configuration, path: string): AccessRights {
	const rights = new AccessRights();
	const grantOption = true;
	rights.grant({ flags: allRights, grantOption });
	const databases = textsIn(config, `${path}.allow_databases`);
	if (databases) {
		rights.revoke({ flags: allRights & ~globalRights });
		rights.grant({ flags: dictionaryRights, database: noDatabase, grantOption });
		rights.grant({ flags: rightFlags("NAMED COLLECTION"), grantOption });
		for (const database of databases) rights.grant({ flags: allRights, database, grantOption });
	}
	const dictionaries = textsIn(config, `${path}.allow_dictionaries`);
	if (dictionaries) {
		rights.revoke({ flags: dictionaryRights, database: noDatabase });
		for (const table of dictionaries) rights.grant({ flags: dictionaryRights, database: noDatabase, table, grantOption });
	}
	if (!config.bool(`${path}.access_management`)) {
		rights.revoke({ flags: rightFlags("ACCESS MANAGEMENT") });
		rights.revoke({ flags: allRights, grantOption });
	}
	return rights;
}

function readUser(config: Configuration, name: string, options: UsersConfigOptions): User {
	const path = `users.${name}`;
	const auth = readAuthentication(config, name, options);
	const user = newUser(encodeUtf8(name));
	return {
		...user,
		auth,
		settings: config.has(`${path}.profile`) ? [{ parent: idFor("settings_profile", textAt(config, `${path}.profile`)) }] : [],
		// Only the first of several elements counts.
		hosts: config.has(`${path}.networks`) ? readHosts(config, `${path}.networks`) : user.hosts,
		rights: readRights(config, path),
		defaultDatabase: textAt(config, `${path}.default_database`),
	};
}

const quotaKeys = [
	["keyed_by_ip", "ip_address"],
	["keyed_by_forwarded_ip", "forwarded_ip_address"],
	["keyed", "client_key_or_user_name"],
] as const;

function readQuota(config: Configuration, name: string): Quota {
	const path = `quotas.${name}`;
	const limits: QuotaLimits[] = [];
	for (const key of config.keys(path)) {
		const interval = `${path}.${key}`;
		const seconds = config.number(`${interval}.duration`);
		if (!key.startsWith("interval") || !(seconds > 0)) continue;
		const max: Record<string, number> = {};
		for (const resource of quotaResources) {
			const most = config.number(`${interval}.${resource}`);
			if (most !== 0) max[resource] = most;
		}
		limits.push({ ...(config.bool(`${interval}.randomize`) && { randomized: true }), seconds, max });
	}
	const users = config.keys("users").filter((user) => config.get(`users.${user}.quota`) === name);
	return {
		...newQuota(encodeUtf8(name)),
		keyType: quotaKeys.find(([key]) => config.has(`${path}.${key}`))?.[1] ?? "user_name",
		limits,
		to: setOf(users.map((user) => idFor("user", encodeUtf8(user)))),
	};
}

/** The name of `<database name="a">` or `<a>`. */
function nameOfKey(config: Configuration, path: string, key: string, word: string): string {
	const named = `${path}.${key}[@name]`;
	return encodeUtf8(isNamed(key, word) && config.has(named) ? config.string(named) : key.replace(/\[.*/, ""));
}

function readRowPolicies(config: Configuration, { othersReadRows }: UsersConfigOptions): RowPolicy[] {
	const users = config.keys("users");
	const filters = new Map<string, { database: string; table: string; byUser: Map<string, string> }>();
	for (const user of users) {
		const databases = `users.${user}.databases`;
		for (const databaseKey of config.keys(databases)) {
			const database = nameOfKey(config, databases, databaseKey, "database");
			const tables = `${databases}.${databaseKey}`;
			for (const tableKey of config.keys(tables)) {
				const table = nameOfKey(config, tables, tableKey, "table");
				const key = `${database}\0${table}`;
				const place = filters.get(key) ?? { database, table, byUser: new Map<string, string>() };
				filters.set(key, place);
				place.byUser.set(user, textAt(config, `${tables}.${tableKey}.filter`));
			}
		}
	}
	return [...filters.keys()].sort().flatMap((key) => {
		const { database, table, byUser } = filters.get(key)!;
		return users.flatMap((user) => {
			const filter = byUser.get(user) ?? (othersReadRows ? undefined : "1");
			const name = encodeUtf8(user);
			return filter === undefined ? [] : [{ ...newRowPolicy({ name, database, table }), filter, to: setOf([idFor("user", name)]) }];
		});
	});
}

function readLimits(config: Configuration, path: string, options: UsersConfigOptions): SettingsElement[] {
	return config.keys(path).map((setting) => {
		checkSettingName(setting, options);
		const valueOf = (key: string) => valueAfter(setting, (settings) => settings.set(setting, textAt(config, `${path}.${setting}.${key}`)));
		let element: SettingsElement = { setting };
		const setWritability = (writability: Writability) => {
			if (element.writability) {
				throw new DbError(
					"NOT_IMPLEMENTED",
					`Not more than one constraint writability specifier (const/readonly/changeable_in_readonly) is allowed for ${setting}`,
				);
			}
			element = { ...element, writability };
		};
		for (const key of config.keys(`${path}.${setting}`)) {
			if (key === "min") element = { ...element, min: valueOf(key) };
			else if (key === "max") element = { ...element, max: valueOf(key) };
			else if (key === "readonly" || key === "const") setWritability("const");
			else if (key !== "changeable_in_readonly") {
				throw new DbError("NOT_IMPLEMENTED", `Setting ${key} value for ${setting} isn't supported`);
			} else if (options.replacesLimits) setWritability("changeable_in_readonly");
			else {
				const reason = "is not allowed unless settings_constraints_replace_previous is enabled";
				throw new DbError("NOT_IMPLEMENTED", `Setting changeable_in_readonly for ${setting} ${reason}`);
			}
		}
		return element;
	});
}

function readProfile(config: Configuration, name: string, options: UsersConfigOptions): SettingsProfile {
	const path = `profiles.${name}`;
	const settings = config.keys(path).flatMap((key): SettingsElement[] => {
		const text = () => textAt(config, `${path}.${key}`);
		if (isNamed(key, "profile")) return [{ parent: idFor("settings_profile", text()) }];
		if (isNamed(key, "constraints")) return readLimits(config, `${path}.${key}`, options);
		checkSettingName(key, options);
		return [{ setting: key, value: valueAfter(key, (settings) => settings.set(key, text())) }];
	});
	return { ...newProfile(encodeUtf8(name)), settings, to: nobody };
}

/** Reads `users`, `quotas` and `profiles`. `path` is the file that they come from. */
export function usersFromConfig(config: Configuration, options: UsersConfigOptions, path = ""): AccessStorage {
	const storage = new AccessStorage("users.xml", "users.xml", path === "" ? {} : { path });
	const add = (entity: Entity) => storage.set(idFor(entity.type, entity.name), entity);
	const addAll = (key: string, word: string, read: (name: string) => Entity) => {
		for (const name of config.keys(key)) {
			try {
				add(read(name));
			} catch (error) {
				throw error instanceof DbError ? error.addMessage(`while parsing ${word} '${name}' in users configuration file`) : error;
			}
		}
	};
	try {
		addAll("users", "user", (name) => readUser(config, name, options));
		addAll("quotas", "quota", (name) => readQuota(config, name));
		for (const policy of readRowPolicies(config, options)) add(policy);
		addAll("profiles", "profile", (name) => readProfile(config, name, options));
	} catch (error) {
		const source = path === "" ? "configuration" : `configuration file '${path}'`;
		throw error instanceof DbError ? error.addMessage(`while loading ${source}`) : error;
	}
	return storage;
}

/** One user who may do everything, for engines without a configuration. */
export function onlyUser(): AccessStorage {
	const storage = new AccessStorage("users.xml", "users.xml");
	const rights = AccessRights.from([{ flags: allRights, grantOption: true }]);
	for (const entity of [{ ...newUser("default"), rights }, newProfile("default")]) storage.set(idFor(entity.type, entity.name), entity);
	return storage;
}

/** The user that programs of the server have, with a password that only the server knows. */
export function localUser(config: Configuration): AccessStorage | undefined {
	if (!config.bool("local_api_user.enabled", true)) return undefined;
	const names = config.string("local_api_user.privileges", "SELECT,INSERT,CREATE TEMPORARY TABLE").split(",");
	const rights = names.map((name) => name.trim()).filter((name) => name !== "");
	if (rights.length === 0) throw new DbError("BAD_ARGUMENTS", "local_api_user.privileges must not be empty");
	const storage = new AccessStorage("local_api", "memory");
	const role = randomUuid();
	storage.set(role, { ...newRole("local_api_role"), rights: AccessRights.from([{ flags: rightFlags(...rights), grantOption: true }]) });
	const user = newUser("local_api_user");
	const password = `${randomUuid()}${randomUuid()}`.replaceAll("-", "");
	storage.set(randomUuid(), {
		...user,
		auth: { type: "plaintext_password", password },
		hosts: { ...user.hosts, local: true },
		roles: grantRole(user.roles, role, false),
	});
	return storage;
}
