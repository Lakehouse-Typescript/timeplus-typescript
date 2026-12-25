/** Access rights that can be granted, with all names they are known by. */

/** On what a right is granted. A `group` only stands for the rights that name it as their parent. */
type AccessTarget = "group" | "global" | "database" | "table" | "view" | "column" | "dictionary" | "named_collection";

/** Name, target, parent and other names. */
export const accessRights: readonly (readonly [name: string, target: AccessTarget, parent: string, otherNames?: string])[] = [
	["SHOW DATABASES", "database", "SHOW"],
	["SHOW TABLES", "table", "SHOW"],
	["SHOW COLUMNS", "column", "SHOW"],
	["SHOW DICTIONARIES", "dictionary", "SHOW"],
	["SHOW FORMAT SCHEMAS", "global", "SHOW"],
	["SHOW FUNCTIONS", "global", "SHOW"],
	["SHOW ALERTS", "global", "SHOW"],
	["SHOW TASKS", "global", "SHOW"],
	["SHOW DISKS", "global", "SHOW"],
	["SHOW", "group", "ALL"],
	["SHOW FILESYSTEM CACHES", "group", "ALL"],
	["SELECT", "column", "ALL"],
	["INSERT", "column", "ALL"],
	["ALTER UPDATE", "column", "ALTER TABLE", "UPDATE"],
	["ALTER DELETE", "column", "ALTER TABLE", "DELETE"],
	["ALTER ADD COLUMN", "column", "ALTER COLUMN", "ADD COLUMN"],
	["ALTER MODIFY COLUMN", "column", "ALTER COLUMN", "MODIFY COLUMN"],
	["ALTER DROP COLUMN", "column", "ALTER COLUMN", "DROP COLUMN"],
	["ALTER COMMENT COLUMN", "column", "ALTER COLUMN", "COMMENT COLUMN"],
	["ALTER CLEAR COLUMN", "column", "ALTER COLUMN", "CLEAR COLUMN"],
	["ALTER RENAME COLUMN", "column", "ALTER COLUMN", "RENAME COLUMN"],
	["ALTER MATERIALIZE COLUMN", "column", "ALTER COLUMN", "MATERIALIZE COLUMN"],
	["ALTER COLUMN", "group", "ALTER TABLE"],
	["ALTER MODIFY COMMENT", "table", "ALTER TABLE", "MODIFY COMMENT"],
	["ALTER ORDER BY", "table", "ALTER INDEX", "ALTER MODIFY ORDER BY, MODIFY ORDER BY"],
	["ALTER SAMPLE BY", "table", "ALTER INDEX", "ALTER MODIFY SAMPLE BY, MODIFY SAMPLE BY"],
	["ALTER ADD INDEX", "table", "ALTER INDEX", "ADD INDEX"],
	["ALTER DROP INDEX", "table", "ALTER INDEX", "DROP INDEX"],
	["ALTER MATERIALIZE INDEX", "table", "ALTER INDEX", "MATERIALIZE INDEX"],
	["ALTER CLEAR INDEX", "table", "ALTER INDEX", "CLEAR INDEX"],
	["ALTER INDEX", "group", "ALTER TABLE", "INDEX"],
	["ALTER ADD PROJECTION", "table", "ALTER PROJECTION", "ADD PROJECTION"],
	["ALTER DROP PROJECTION", "table", "ALTER PROJECTION", "DROP PROJECTION"],
	["ALTER MATERIALIZE PROJECTION", "table", "ALTER PROJECTION", "MATERIALIZE PROJECTION"],
	["ALTER CLEAR PROJECTION", "table", "ALTER PROJECTION", "CLEAR PROJECTION"],
	["ALTER PROJECTION", "group", "ALTER TABLE", "PROJECTION"],
	["ALTER ADD CONSTRAINT", "table", "ALTER CONSTRAINT", "ADD CONSTRAINT"],
	["ALTER DROP CONSTRAINT", "table", "ALTER CONSTRAINT", "DROP CONSTRAINT"],
	["ALTER CONSTRAINT", "group", "ALTER TABLE", "CONSTRAINT"],
	["ALTER TTL", "table", "ALTER TABLE", "ALTER MODIFY TTL, MODIFY TTL"],
	["ALTER MATERIALIZE TTL", "table", "ALTER TABLE", "MATERIALIZE TTL"],
	["ALTER SETTINGS", "table", "ALTER TABLE", "ALTER SETTING, ALTER MODIFY SETTING, MODIFY SETTING, RESET SETTING"],
	["ALTER MOVE PARTITION", "table", "ALTER TABLE", "ALTER MOVE PART, MOVE PARTITION, MOVE PART"],
	["ALTER FETCH PARTITION", "table", "ALTER TABLE", "ALTER FETCH PART, FETCH PARTITION"],
	["ALTER FREEZE PARTITION", "table", "ALTER TABLE", "FREEZE PARTITION, UNFREEZE"],
	[
		"ALTER DATABASE SETTINGS",
		"database",
		"ALTER DATABASE",
		"ALTER DATABASE SETTING, ALTER MODIFY DATABASE SETTING, MODIFY DATABASE SETTING",
	],
	["ALTER NAMED COLLECTION", "group", "ALTER"],
	["ALTER TABLE", "group", "ALTER"],
	["ALTER DATABASE", "group", "ALTER"],
	["ALTER VIEW REFRESH", "view", "ALTER VIEW", "ALTER LIVE VIEW REFRESH, REFRESH VIEW"],
	["ALTER VIEW MODIFY QUERY", "view", "ALTER VIEW", "ALTER TABLE MODIFY QUERY"],
	["ALTER VIEW", "group", "ALTER"],
	["ALTER", "group", "ALL"],
	["CREATE DATABASE", "database", "CREATE"],
	["CREATE TABLE", "table", "CREATE"],
	["CREATE VIEW", "view", "CREATE"],
	["CREATE DICTIONARY", "dictionary", "CREATE"],
	["CREATE TEMPORARY TABLE", "global", "CREATE"],
	["CREATE FUNCTION", "global", "CREATE"],
	["CREATE FORMAT SCHEMA", "global", "CREATE"],
	["CREATE DISK", "global", "CREATE"],
	["CREATE STORAGE POLICY", "global", "CREATE"],
	["CREATE ALERT", "global", "CREATE"],
	["CREATE TASK", "global", "CREATE"],
	["CREATE NAMED COLLECTION", "global", "CREATE"],
	["CREATE", "group", "ALL"],
	["DROP DATABASE", "database", "DROP"],
	["DROP TABLE", "table", "DROP"],
	["DROP VIEW", "view", "DROP"],
	["DROP DICTIONARY", "dictionary", "DROP"],
	["DROP FUNCTION", "global", "DROP"],
	["DROP FORMAT SCHEMA", "global", "DROP"],
	["DROP DISK", "global", "DROP"],
	["DROP STORAGE POLICY", "global", "DROP"],
	["DROP ALERT", "global", "DROP"],
	["DROP TASK", "global", "DROP"],
	["DROP NAMED COLLECTION", "global", "DROP"],
	["DROP", "group", "ALL"],
	["TRUNCATE", "table", "ALL", "TRUNCATE TABLE"],
	["OPTIMIZE", "table", "ALL", "OPTIMIZE TABLE"],
	["BACKUP", "table", "ALL"],
	["KILL QUERY", "global", "ALL"],
	["KILL TRANSACTION", "global", "ALL"],
	["MOVE PARTITION BETWEEN SHARDS", "global", "ALL"],
	["CREATE USER", "global", "ACCESS MANAGEMENT"],
	["ALTER USER", "global", "ACCESS MANAGEMENT"],
	["DROP USER", "global", "ACCESS MANAGEMENT"],
	["CREATE ROLE", "global", "ACCESS MANAGEMENT"],
	["ALTER ROLE", "global", "ACCESS MANAGEMENT"],
	["DROP ROLE", "global", "ACCESS MANAGEMENT"],
	["ROLE ADMIN", "global", "ACCESS MANAGEMENT"],
	["CREATE ROW POLICY", "table", "ACCESS MANAGEMENT", "CREATE POLICY"],
	["ALTER ROW POLICY", "table", "ACCESS MANAGEMENT", "ALTER POLICY"],
	["DROP ROW POLICY", "table", "ACCESS MANAGEMENT", "DROP POLICY"],
	["CREATE QUOTA", "global", "ACCESS MANAGEMENT"],
	["ALTER QUOTA", "global", "ACCESS MANAGEMENT"],
	["DROP QUOTA", "global", "ACCESS MANAGEMENT"],
	["CREATE SETTINGS PROFILE", "global", "ACCESS MANAGEMENT", "CREATE PROFILE"],
	["ALTER SETTINGS PROFILE", "global", "ACCESS MANAGEMENT", "ALTER PROFILE"],
	["DROP SETTINGS PROFILE", "global", "ACCESS MANAGEMENT", "DROP PROFILE"],
	["SHOW USERS", "global", "SHOW ACCESS", "SHOW CREATE USER"],
	["SHOW ROLES", "global", "SHOW ACCESS", "SHOW CREATE ROLE"],
	["SHOW ROW POLICIES", "table", "SHOW ACCESS", "SHOW POLICIES, SHOW CREATE ROW POLICY, SHOW CREATE POLICY"],
	["SHOW QUOTAS", "global", "SHOW ACCESS", "SHOW CREATE QUOTA"],
	["SHOW SETTINGS PROFILES", "global", "SHOW ACCESS", "SHOW PROFILES, SHOW CREATE SETTINGS PROFILE, SHOW CREATE PROFILE"],
	["SHOW ACCESS", "group", "ACCESS MANAGEMENT"],
	["ACCESS MANAGEMENT", "group", "ALL"],
	["SHOW NAMED COLLECTIONS", "named_collection", "NAMED COLLECTION ADMIN", "SHOW NAMED COLLECTIONS"],
	["SHOW NAMED COLLECTIONS SECRETS", "named_collection", "NAMED COLLECTION ADMIN", "SHOW NAMED COLLECTIONS SECRETS"],
	["NAMED COLLECTION", "named_collection", "NAMED COLLECTION ADMIN", "NAMED COLLECTION USAGE, USE NAMED COLLECTION"],
	["NAMED COLLECTION ADMIN", "named_collection", "ALL", "NAMED COLLECTION CONTROL"],
	["SYSTEM SHUTDOWN", "global", "SYSTEM", "SYSTEM KILL, SHUTDOWN"],
	["SYSTEM DROP DNS CACHE", "global", "SYSTEM DROP CACHE", "SYSTEM DROP DNS, DROP DNS CACHE, DROP DNS"],
	["SYSTEM DROP CONNECTIONS CACHE", "global", "SYSTEM DROP CACHE", "SYSTEM DROP CONNECTIONS CACHE, DROP CONNECTIONS CACHE"],
	["SYSTEM DROP MARK CACHE", "global", "SYSTEM DROP CACHE", "SYSTEM DROP MARK, DROP MARK CACHE, DROP MARKS"],
	["SYSTEM DROP UNCOMPRESSED CACHE", "global", "SYSTEM DROP CACHE", "SYSTEM DROP UNCOMPRESSED, DROP UNCOMPRESSED CACHE, DROP UNCOMPRESSED"],
	["SYSTEM DROP MMAP CACHE", "global", "SYSTEM DROP CACHE", "SYSTEM DROP MMAP, DROP MMAP CACHE, DROP MMAP"],
	[
		"SYSTEM DROP COMPILED EXPRESSION CACHE",
		"global",
		"SYSTEM DROP CACHE",
		"SYSTEM DROP COMPILED EXPRESSION, DROP COMPILED EXPRESSION CACHE, DROP COMPILED EXPRESSIONS",
	],
	["SYSTEM DROP FILESYSTEM CACHE", "global", "SYSTEM DROP CACHE", "SYSTEM DROP FILESYSTEM CACHE, DROP FILESYSTEM CACHE"],
	["SYSTEM DROP SCHEMA CACHE", "global", "SYSTEM DROP CACHE", "SYSTEM DROP SCHEMA CACHE, DROP SCHEMA CACHE"],
	["SYSTEM DROP FORMAT SCHEMA CACHE", "global", "SYSTEM DROP CACHE", "SYSTEM DROP FORMAT SCHEMA CACHE, DROP FORMAT SCHEMA CACHE"],
	["SYSTEM DROP S3 CLIENT CACHE", "global", "SYSTEM DROP CACHE", "SYSTEM DROP S3 CLIENT, DROP S3 CLIENT CACHE"],
	["SYSTEM DROP CACHE", "group", "SYSTEM", "DROP CACHE"],
	["SYSTEM RELOAD CONFIG", "global", "SYSTEM RELOAD", "RELOAD CONFIG"],
	["SYSTEM RELOAD USERS", "global", "SYSTEM RELOAD", "RELOAD USERS"],
	["SYSTEM RELOAD DICTIONARY", "global", "SYSTEM RELOAD", "SYSTEM RELOAD DICTIONARIES, RELOAD DICTIONARY, RELOAD DICTIONARIES"],
	["SYSTEM RELOAD MODEL", "global", "SYSTEM RELOAD", "SYSTEM RELOAD MODELS, RELOAD MODEL, RELOAD MODELS"],
	["SYSTEM RELOAD FUNCTION", "global", "SYSTEM RELOAD", "SYSTEM RELOAD FUNCTIONS, RELOAD FUNCTION, RELOAD FUNCTIONS"],
	["SYSTEM RELOAD EMBEDDED DICTIONARIES", "global", "SYSTEM RELOAD", "RELOAD EMBEDDED DICTIONARIES"],
	["SYSTEM RELOAD", "group", "SYSTEM"],
	["SYSTEM RESTART DISK", "global", "SYSTEM", "SYSTEM RESTART DISK"],
	["SYSTEM MERGES", "table", "SYSTEM", "SYSTEM STOP MERGES, SYSTEM START MERGES, STOP MERGES, START MERGES"],
	["SYSTEM TTL MERGES", "table", "SYSTEM", "SYSTEM STOP TTL MERGES, SYSTEM START TTL MERGES, STOP TTL MERGES, START TTL MERGES"],
	["SYSTEM FETCHES", "table", "SYSTEM", "SYSTEM STOP FETCHES, SYSTEM START FETCHES, STOP FETCHES, START FETCHES"],
	["SYSTEM MOVES", "table", "SYSTEM", "SYSTEM STOP MOVES, SYSTEM START MOVES, STOP MOVES, START MOVES"],
	[
		"SYSTEM DISTRIBUTED SENDS",
		"table",
		"SYSTEM SENDS",
		"SYSTEM STOP DISTRIBUTED SENDS, SYSTEM START DISTRIBUTED SENDS, STOP DISTRIBUTED SENDS, START DISTRIBUTED SENDS",
	],
	[
		"SYSTEM REPLICATED SENDS",
		"table",
		"SYSTEM SENDS",
		"SYSTEM STOP REPLICATED SENDS, SYSTEM START REPLICATED SENDS, STOP REPLICATED SENDS, START REPLICATED SENDS",
	],
	["SYSTEM SENDS", "group", "SYSTEM", "SYSTEM STOP SENDS, SYSTEM START SENDS, STOP SENDS, START SENDS"],
	[
		"SYSTEM REPLICATION QUEUES",
		"table",
		"SYSTEM",
		"SYSTEM STOP REPLICATION QUEUES, SYSTEM START REPLICATION QUEUES, STOP REPLICATION QUEUES, START REPLICATION QUEUES",
	],
	["SYSTEM DROP REPLICA", "table", "SYSTEM", "DROP REPLICA"],
	["SYSTEM SYNC REPLICA", "table", "SYSTEM", "SYNC REPLICA"],
	["SYSTEM REPLICA READINESS", "global", "SYSTEM", "SYSTEM REPLICA READY, SYSTEM REPLICA UNREADY"],
	["SYSTEM RESTART REPLICA", "table", "SYSTEM", "RESTART REPLICA"],
	["SYSTEM RESTORE REPLICA", "table", "SYSTEM", "RESTORE REPLICA"],
	["SYSTEM WAIT LOADING PARTS", "table", "SYSTEM", "WAIT LOADING PARTS"],
	["SYSTEM SYNC DATABASE REPLICA", "database", "SYSTEM", "SYNC DATABASE REPLICA"],
	["SYSTEM SYNC TRANSACTION LOG", "global", "SYSTEM", "SYNC TRANSACTION LOG"],
	["SYSTEM FLUSH DISTRIBUTED", "table", "SYSTEM FLUSH", "FLUSH DISTRIBUTED"],
	["SYSTEM FLUSH LOGS", "global", "SYSTEM FLUSH", "FLUSH LOGS"],
	["SYSTEM FLUSH", "group", "SYSTEM"],
	[
		"SYSTEM THREAD FUZZER",
		"global",
		"SYSTEM",
		"SYSTEM START THREAD FUZZER, SYSTEM STOP THREAD FUZZER, START THREAD FUZZER, STOP THREAD FUZZER",
	],
	["SYSTEM UNFREEZE", "global", "SYSTEM", "SYSTEM UNFREEZE"],
	["SYSTEM TASK", "global", "SYSTEM", "SYSTEM PAUSE TASK, SYSTEM RESUME TASK"],
	[
		"SYSTEM JEMALLOC",
		"global",
		"SYSTEM",
		"SYSTEM JEMALLOC PURGE, SYSTEM JEMALLOC ENABLE PROFILE, SYSTEM JEMALLOC DISABLE PROFILE, SYSTEM JEMALLOC FLUSH PROFILE",
	],
	["SYSTEM", "group", "ALL"],
	["dictGet", "dictionary", "ALL", "dictHas, dictGetHierarchy, dictIsIn"],
	["addressToLine", "global", "INTROSPECTION"],
	["addressToLineWithInlines", "global", "INTROSPECTION"],
	["addressToSymbol", "global", "INTROSPECTION"],
	["demangle", "global", "INTROSPECTION"],
	["INTROSPECTION", "group", "ALL", "INTROSPECTION FUNCTIONS"],
	["FILE", "global", "SOURCES"],
	["URL", "global", "SOURCES"],
	["REMOTE", "global", "SOURCES"],
	["MONGO", "global", "SOURCES"],
	["MEILISEARCH", "global", "SOURCES"],
	["MYSQL", "global", "SOURCES"],
	["POSTGRES", "global", "SOURCES"],
	["SQLITE", "global", "SOURCES"],
	["ODBC", "global", "SOURCES"],
	["JDBC", "global", "SOURCES"],
	["HDFS", "global", "SOURCES"],
	["S3", "global", "SOURCES"],
	["HIVE", "global", "SOURCES"],
	["AZURE", "global", "SOURCES"],
	["SOURCES", "group", "ALL"],
	["CLUSTER", "global", "ALL"],
	["ALL", "group", "NONE", "ALL PRIVILEGES"],
	["NONE", "group", "NONE", "USAGE, NO PRIVILEGES"],
];

interface AccessNode {
	name: string;
	/** One bit for each right that is not a group. */
	flags: bigint;
	children: AccessNode[];
}

const nodes = new Map<string, AccessNode>();
const flagsByName = new Map<string, bigint>();

function nodeOf(name: string): AccessNode {
	let node = nodes.get(name);
	if (!node) nodes.set(name, (node = { name, flags: 0n, children: [] }));
	return node;
}

/** Rights that can be granted on a column, a table, a database, and everywhere. */
export const grantable = { column: 0n, table: 0n, database: 0n, global: 0n };

let nextBit = 1n;
for (const [name, target, parent] of accessRights) {
	const node = nodeOf(name);
	if (target !== "group") {
		node.flags = nextBit;
		nextBit <<= 1n;
		if (target === "column") grantable.column |= node.flags;
		if (target === "column" || target === "table" || target === "view" || target === "dictionary") grantable.table |= node.flags;
		if (target !== "global" && target !== "named_collection") grantable.database |= node.flags;
	}
	if (parent !== "NONE") nodeOf(parent).children.push(node);
}

/** Adds the rights of its members to each group. */
function collectFlags(node: AccessNode): bigint {
	for (const child of node.children) node.flags |= collectFlags(child);
	return node.flags;
}
const all = nodeOf("ALL");
grantable.global = collectFlags(all);
for (const [name, , , otherNames] of accessRights) {
	for (const known of [name, ...(otherNames?.split(", ") ?? [])]) flagsByName.set(known.toUpperCase(), nodeOf(name).flags);
}

/** The bits of a right by any of its names. */
export function accessFlags(name: string): bigint | undefined {
	return flagsByName.get(name.toUpperCase());
}

/** The shortest list of names that stands for these bits. */
export function accessNames(flags: bigint, node: AccessNode = all): string[] {
	const common = flags & node.flags;
	if (common === 0n) return [];
	return common === node.flags ? [node.name] : node.children.flatMap((child) => accessNames(flags, child));
}
