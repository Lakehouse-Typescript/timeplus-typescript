import { accessRights } from "../../parser/access-types.ts";
import { defineTable } from "./system-table.ts";

/** Users, roles, rights, quotas and profiles as the default configuration of Proton has them. */

const accessType = `enum16(${accessRights.map(([name], i) => `'${name}' = ${i}`).join(", ")})`;

interface User {
	readonly name: string;
	readonly id: string;
	readonly storage: string;
	readonly address?: string;
	readonly hostName?: string;
	readonly database: string;
}

const anywhere = { storage: "users.xml", address: "::/0" };
const users: readonly User[] = [
	{ name: "default", id: "94309d50-4f52-5250-31bd-74fecac179db", ...anywhere, database: "default" },
	{ name: "proton", id: "fb380272-2087-1788-1d55-894773ed6adc", storage: "users.xml", hostName: "localhost", database: "default" },
	{ name: "pgadmin", id: "f0c9f36f-f3a3-99c2-509c-98fec9da42a0", ...anywhere, database: "default" },
	{ name: "system", id: "3efd4387-2eaa-8871-e6da-b6ae1ed790a3", ...anywhere, database: "system" },
	{ name: "neutron", id: "9cbe26af-6dc7-19b1-31a5-93cef044d1fb", ...anywhere, database: "neutron" },
];

interface Grant {
	readonly user: string;
	readonly access: string;
	/** Everywhere if it is left out. */
	readonly database?: string;
	readonly withGrantOption?: boolean;
}

const list = (names: string): string[] => names.split(",").map((name) => name.trim());

/** Rights that do not belong to a database, those in the own database of a user, and those for dictionaries without a database. */
const globalRights =
	list(`SHOW FORMAT SCHEMAS, SHOW FUNCTIONS, SHOW ALERTS, SHOW TASKS, SHOW DISKS, CREATE TEMPORARY TABLE, CREATE FUNCTION,
	CREATE FORMAT SCHEMA, CREATE DISK, CREATE STORAGE POLICY, CREATE ALERT, CREATE TASK, CREATE NAMED COLLECTION, DROP FUNCTION,
	DROP FORMAT SCHEMA, DROP DISK, DROP STORAGE POLICY, DROP ALERT, DROP TASK, DROP NAMED COLLECTION, KILL QUERY, KILL TRANSACTION,
	MOVE PARTITION BETWEEN SHARDS, NAMED COLLECTION, SYSTEM SHUTDOWN, SYSTEM DROP CACHE, SYSTEM RELOAD, SYSTEM RESTART DISK,
	SYSTEM REPLICA READINESS, SYSTEM SYNC TRANSACTION LOG, SYSTEM FLUSH LOGS, SYSTEM THREAD FUZZER, SYSTEM UNFREEZE, SYSTEM TASK,
	SYSTEM JEMALLOC, INTROSPECTION, SOURCES, CLUSTER`);
const dictionaryRights = list("SHOW DICTIONARIES, CREATE DICTIONARY, DROP DICTIONARY, dictGet");
const databaseRights =
	list(`SHOW DATABASES, SHOW TABLES, SHOW COLUMNS, SHOW DICTIONARIES, SELECT, INSERT, ALTER, CREATE DATABASE, CREATE TABLE,
	CREATE VIEW, CREATE DICTIONARY, DROP DATABASE, DROP TABLE, DROP VIEW, DROP DICTIONARY, TRUNCATE, OPTIMIZE, BACKUP, SYSTEM MERGES,
	SYSTEM TTL MERGES, SYSTEM FETCHES, SYSTEM MOVES, SYSTEM SENDS, SYSTEM REPLICATION QUEUES, SYSTEM DROP REPLICA, SYSTEM SYNC REPLICA,
	SYSTEM RESTART REPLICA, SYSTEM RESTORE REPLICA, SYSTEM WAIT LOADING PARTS, SYSTEM SYNC DATABASE REPLICA, SYSTEM FLUSH DISTRIBUTED,
	dictGet`);

function* grants(): Generator<Grant, void> {
	for (const { name: user, database } of users) {
		if (user === "proton") {
			yield { user, access: "ALL", withGrantOption: true };
			continue;
		}
		for (const access of globalRights) yield { user, access };
		for (const access of dictionaryRights) yield { user, access, database: "<no_database>" };
		for (const access of databaseRights) yield { user, access, database };
	}
}

const none = (): never[] => [];

export const accessTables = [
	defineTable<User>({
		name: "users",
		columns: {
			name: ["string", (user) => user.name],
			id: ["uuid", (user) => user.id],
			storage: ["string", (user) => user.storage],
			auth_type: [
				"enum8('no_password' = 0, 'plaintext_password' = 1, 'sha256_password' = 2, 'double_sha1_password' = 3, 'ldap' = 4, 'kerberos' = 5)",
				() => "plaintext_password",
			],
			auth_params: ["string", () => "{}"],
			host_ip: ["array(string)", (user) => (user.address === undefined ? [] : [user.address])],
			host_names: ["array(string)", (user) => (user.hostName === undefined ? [] : [user.hostName])],
			host_names_regexp: ["array(string)"],
			host_names_like: ["array(string)"],
			default_roles_all: ["uint8", () => true],
			default_roles_list: ["array(string)"],
			default_roles_except: ["array(string)"],
			grantees_any: ["uint8", () => true],
			grantees_list: ["array(string)"],
			grantees_except: ["array(string)"],
			default_database: ["string", (user) => user.database],
		},
		items: () => users,
	}),
	defineTable<Grant>({
		name: "grants",
		columns: {
			user_name: ["nullable(string)", (grant) => grant.user],
			role_name: ["nullable(string)", () => null],
			access_type: [accessType, (grant) => grant.access],
			database: ["nullable(string)", (grant) => grant.database ?? null],
			table: ["nullable(string)", () => null],
			column: ["nullable(string)", () => null],
			is_partial_revoke: ["uint8"],
			grant_option: ["uint8", (grant) => grant.withGrantOption],
		},
		items: grants,
	}),
	defineTable<(typeof accessRights)[number]>({
		name: "privileges",
		columns: {
			privilege: [accessType, ([name, target, parent, otherNames]) => name],
			aliases: ["array(string)", ([name, target, parent, otherNames]) => (otherNames ? list(otherNames) : [])],
			level: [
				"nullable(enum8('GLOBAL' = 0, 'DATABASE' = 1, 'TABLE' = 2, 'DICTIONARY' = 3, 'VIEW' = 4, 'COLUMN' = 5, 'NAMED_COLLECTION' = 6, 'USER_NAME' = 7, 'TABLE_ENGINE' = 8))",
				([name, target, parent, otherNames]) => (target === "group" ? null : target.toUpperCase()),
			],
			parent_group: [`nullable(${accessType})`, ([name, target, parent, otherNames]) => (parent === "NONE" ? null : parent)],
		},
		items: () => accessRights,
	}),
	defineTable<never>({
		name: "roles",
		columns: {
			name: ["string"],
			id: ["uuid"],
			storage: ["string"],
		},
		items: none,
	}),
	defineTable<never>({
		name: "role_grants",
		columns: {
			user_name: ["nullable(string)"],
			role_name: ["nullable(string)"],
			granted_role_name: ["string"],
			granted_role_is_default: ["uint8"],
			with_admin_option: ["uint8"],
		},
		items: none,
	}),
	defineTable<string>({
		name: "current_roles",
		columns: {
			role_name: ["string", (role) => role],
			with_admin_option: ["uint8"],
			is_default: ["uint8"],
		},
		items: ({ origin }) => origin?.currentRoles ?? [],
	}),
	defineTable<string>({
		name: "enabled_roles",
		columns: {
			role_name: ["string", (role) => role],
			with_admin_option: ["uint8"],
			is_current: ["uint8", (role, context) => context.origin?.currentRoles?.includes(role)],
			is_default: ["uint8", (role, context) => context.origin?.defaultRoles?.includes(role)],
		},
		items: ({ origin }) => origin?.enabledRoles ?? [],
	}),
	defineTable<string>({
		name: "quotas",
		columns: {
			name: ["string", (name) => name],
			id: ["uuid", () => "e66c72d8-fbd2-c174-0df3-7cbfd0c3d635"],
			storage: ["string", () => "users.xml"],
			keys: ["array(enum8('user_name' = 1, 'ip_address' = 2, 'forwarded_ip_address' = 3, 'client_key' = 4))", () => ["user_name"]],
			durations: ["array(uint32)"],
			apply_to_all: ["uint8"],
			apply_to_list: ["array(string)", () => ["default"]],
			apply_to_except: ["array(string)"],
		},
		items: () => ["default"],
	}),
	defineTable<never>({
		name: "quota_limits",
		columns: {
			quota_name: ["string"],
			duration: ["uint32"],
			is_randomized_interval: ["uint8"],
			max_queries: ["nullable(uint64)"],
			max_query_selects: ["nullable(uint64)"],
			max_query_inserts: ["nullable(uint64)"],
			max_errors: ["nullable(uint64)"],
			max_result_rows: ["nullable(uint64)"],
			max_result_bytes: ["nullable(uint64)"],
			max_read_rows: ["nullable(uint64)"],
			max_read_bytes: ["nullable(uint64)"],
			max_execution_time: ["nullable(float64)"],
			max_written_bytes: ["nullable(uint64)"],
		},
		items: none,
	}),
	defineTable<never>({
		name: "quota_usage",
		columns: {
			quota_name: ["string"],
			quota_key: ["string"],
			start_time: ["nullable(datetime)"],
			end_time: ["nullable(datetime)"],
			duration: ["nullable(uint32)"],
			queries: ["nullable(uint64)"],
			max_queries: ["nullable(uint64)"],
			query_selects: ["nullable(uint64)"],
			max_query_selects: ["nullable(uint64)"],
			query_inserts: ["nullable(uint64)"],
			max_query_inserts: ["nullable(uint64)"],
			errors: ["nullable(uint64)"],
			max_errors: ["nullable(uint64)"],
			result_rows: ["nullable(uint64)"],
			max_result_rows: ["nullable(uint64)"],
			result_bytes: ["nullable(uint64)"],
			max_result_bytes: ["nullable(uint64)"],
			read_rows: ["nullable(uint64)"],
			max_read_rows: ["nullable(uint64)"],
			read_bytes: ["nullable(uint64)"],
			max_read_bytes: ["nullable(uint64)"],
			execution_time: ["nullable(float64)"],
			max_execution_time: ["nullable(float64)"],
			written_bytes: ["nullable(uint64)"],
			max_written_bytes: ["nullable(uint64)"],
		},
		items: none,
	}),
	defineTable<never>({
		name: "quotas_usage",
		columns: {
			quota_name: ["string"],
			quota_key: ["string"],
			is_current: ["uint8"],
			start_time: ["nullable(datetime)"],
			end_time: ["nullable(datetime)"],
			duration: ["nullable(uint32)"],
			queries: ["nullable(uint64)"],
			max_queries: ["nullable(uint64)"],
			query_selects: ["nullable(uint64)"],
			max_query_selects: ["nullable(uint64)"],
			query_inserts: ["nullable(uint64)"],
			max_query_inserts: ["nullable(uint64)"],
			errors: ["nullable(uint64)"],
			max_errors: ["nullable(uint64)"],
			result_rows: ["nullable(uint64)"],
			max_result_rows: ["nullable(uint64)"],
			result_bytes: ["nullable(uint64)"],
			max_result_bytes: ["nullable(uint64)"],
			read_rows: ["nullable(uint64)"],
			max_read_rows: ["nullable(uint64)"],
			read_bytes: ["nullable(uint64)"],
			max_read_bytes: ["nullable(uint64)"],
			execution_time: ["nullable(float64)"],
			max_execution_time: ["nullable(float64)"],
			written_bytes: ["nullable(uint64)"],
			max_written_bytes: ["nullable(uint64)"],
		},
		items: none,
	}),
	defineTable<never>({
		name: "row_policies",
		columns: {
			name: ["string"],
			short_name: ["string"],
			database: ["string"],
			table: ["string"],
			id: ["uuid"],
			storage: ["string"],
			select_filter: ["nullable(string)"],
			is_restrictive: ["uint8"],
			apply_to_all: ["uint8"],
			apply_to_list: ["array(string)"],
			apply_to_except: ["array(string)"],
		},
		items: none,
	}),
	defineTable<string>({
		name: "settings_profiles",
		columns: {
			name: ["string", (name) => name],
			id: ["uuid", () => "4bfbe653-9137-0ea6-b97d-dc391ec9a919"],
			storage: ["string", () => "users.xml"],
			num_elements: ["uint64"],
			apply_to_all: ["uint8"],
			apply_to_list: ["array(string)"],
			apply_to_except: ["array(string)"],
		},
		items: () => ["default"],
	}),
	defineTable<string>({
		name: "settings_profile_elements",
		columns: {
			profile_name: ["nullable(string)", () => null],
			user_name: ["nullable(string)", (user) => user],
			role_name: ["nullable(string)", () => null],
			index: ["uint64"],
			setting_name: ["nullable(string)", () => null],
			value: ["nullable(string)", () => null],
			min: ["nullable(string)", () => null],
			max: ["nullable(string)", () => null],
			writability: ["nullable(enum8('WRITABLE' = 0, 'CONST' = 1, 'CHANGEABLE_IN_READONLY' = 2))", () => null],
			inherit_profile: ["nullable(string)", () => "default"],
		},
		items: () => ["default"],
	}),
	defineTable<string>({
		name: "user_directories",
		columns: {
			name: ["string", (name) => name],
			type: ["string", (name) => name],
			params: ["string", () => "{}"],
			precedence: ["uint64", (name) => (name === "metastore" ? 1 : 2)],
		},
		items: () => ["metastore", "users.xml"],
	}),
];
