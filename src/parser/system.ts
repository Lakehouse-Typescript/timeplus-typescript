import { partitionRule } from "./alter.ts";
import type { BackupElement, BackupQuery, Partition, SystemQuery } from "./ast.ts";
import { engineRule } from "./columns.ts";
import { nameRule, parsePlainTableName, parseTableTarget } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { literalRule, stringRule } from "./literals.ts";
import { describe, keyword, type Parser, parseMany, type Rule, rule } from "./parser.ts";
import { settingsListRule } from "./settings.ts";
import { badGet } from "./syntax-error.ts";

/** `SYSTEM …`, `BACKUP` and `RESTORE`. */

const SYSTEM = keyword("SYSTEM");
const FOR = keyword("FOR");
const ON_VOLUME = keyword("ON VOLUME");
const PERMANENT = keyword("PERMANENT");
const PROTOBUF = keyword("Protobuf");
const REQUIREMENTS = keyword("REQUIREMENTS");
const INDEX_URL = keyword("INDEX_URL");
const EXTRA_INDEX_URL = keyword("EXTRA_INDEX_URL");

/** Reads what follows a command. */
type Rest = (parser: Parser, node: SystemQuery) => boolean;

const nothing: Rest = () => true;

const parseTarget: Rest = (parser, node) => {
	const target = parseTableTarget(parser, true);
	Object.assign(node, target);
	return target !== undefined;
};
const parseOptionalTarget: Rest = (parser, node) => {
	const start = parser.pos;
	if (!parseTarget(parser, node)) parser.pos = start;
	return true;
};

const parseMerges: Rest = (parser, node) => {
	if (!parser.keyword(ON_VOLUME)) return parseOptionalTarget(parser, node);
	const policy = nameRule(parser);
	const volume = policy !== undefined && parser.token(Token.Dot) ? nameRule(parser) : undefined;
	if (volume === undefined) return false;
	node.storagePolicy = policy!;
	node.volume = volume;
	return true;
};

const parseDictionary: Rest = (parser, node) => {
	const name = stringRule(parser);
	if (name === undefined) return parseTarget(parser, node);
	node.table = name;
	return true;
};

const parseShard: Rest = (parser, node) => {
	const shard = parseTarget(parser, node) ? literalRule(parser)?.value : undefined;
	if (!shard) return false;
	if (shard.type !== "uint64") throw badGet(shard, "UInt64");
	node.shard = Number(BigInt.asUintN(32, shard.value));
	return true;
};

const parseView: Rest = (parser, node) => {
	if (!parseTarget(parser, node)) return false;
	if (parser.keyword(PERMANENT)) node.permanent = true;
	return true;
};

const parseSchemaCache: Rest = (parser, node) => {
	if (!parser.keyword(FOR)) return true;
	if (!parser.keyword(PROTOBUF)) return false;
	node.schemaCacheFormat = "Protobuf";
	return true;
};

const logLevels = ["none", "fatal", "critical", "error", "warning", "notice", "information", "debug", "trace", "test"];
const logLevel = describe(`valid log level (${logLevels.join(", ")})`);

const parseLogLevel: Rest = (parser, node) => {
	const level = (stringRule(parser) ?? nameRule(parser))?.toLowerCase();
	if (level === undefined) return false;
	if (!logLevels.includes(level)) {
		parser.expect(logLevel);
		return false;
	}
	node.logLevel = level;
	if (!parser.keyword(FOR)) return true;
	const logger = stringRule(parser);
	if (logger !== undefined) node.loggerName = logger;
	return logger !== undefined;
};

const parseInstall: Rest = (parser, node) => {
	const isRequirements = parser.keyword(REQUIREMENTS);
	const first = stringRule(parser);
	if (first === undefined) return false;
	const wanted: NonNullable<SystemQuery["pythonPackage"]> = isRequirements ? { requirements: first } : { name: first };
	node.pythonPackage = wanted;
	const version = isRequirements ? undefined : stringRule(parser);
	if (version !== undefined) wanted.version = version;
	for (;;) {
		const isMain = parser.keyword(INDEX_URL);
		if (!isMain && !parser.keyword(EXTRA_INDEX_URL)) return true;
		const url = stringRule(parser);
		if (url === undefined) return false;
		if (isMain) wanted.indexUrl = url;
		else (wanted.extraIndexUrls ??= []).push(url);
	}
};

const parseUninstall: Rest = (parser, node) => {
	const name = stringRule(parser);
	if (name !== undefined) node.pythonPackage = { name };
	return name !== undefined;
};

/** All commands in the order in which they are tried; those without a parser are known but not available. */
const commands: [words: string, rest?: Rest, command?: string][] = [
	["UNKNOWN"],
	["SHUTDOWN"],
	["KILL"],
	["SUSPEND"],
	["DROP DNS CACHE"],
	["DROP CONNECTIONS CACHE"],
	["DROP MARK CACHE"],
	["DROP UNCOMPRESSED CACHE"],
	["DROP INDEX MARK CACHE"],
	["DROP INDEX UNCOMPRESSED CACHE"],
	["DROP MMAP CACHE", nothing],
	["DROP COMPILED EXPRESSION CACHE", nothing],
	["DROP FILESYSTEM CACHE"],
	["DROP SCHEMA CACHE"],
	["DROP FORMAT SCHEMA CACHE", parseSchemaCache],
	["DROP S3 CLIENT CACHE"],
	["STOP LISTEN QUERIES"],
	["START LISTEN QUERIES"],
	["RESTART REPLICAS"],
	["RESTART REPLICA"],
	["RESTORE REPLICA"],
	["WAIT LOADING PARTS"],
	["DROP REPLICA"],
	["JEMALLOC PURGE", nothing],
	["JEMALLOC ENABLE PROFILE", nothing],
	["JEMALLOC DISABLE PROFILE", nothing],
	["JEMALLOC FLUSH PROFILE", nothing],
	["SYNC REPLICA"],
	["RELOAD DICTIONARY", parseDictionary],
	["RELOAD DICTIONARIES"],
	["RELOAD MODEL"],
	["RELOAD MODELS"],
	["RELOAD FUNCTION"],
	["RELOAD FUNCTIONS"],
	["RELOAD EMBEDDED DICTIONARIES"],
	["RELOAD CONFIG"],
	["RESTART DISK"],
	["STOP MERGES", parseMerges],
	["START MERGES", parseMerges],
	["STOP TTL MERGES", parseOptionalTarget],
	["START TTL MERGES", parseOptionalTarget],
	["STOP FETCHES"],
	["START FETCHES"],
	["STOP MOVES"],
	["START MOVES"],
	["STOP REPLICATED SENDS"],
	["START REPLICATED SENDS"],
	["STOP REPLICATION QUEUES"],
	["START REPLICATION QUEUES"],
	["FLUSH LOGS", nothing],
	["FLUSH DISTRIBUTED"],
	["STOP DISTRIBUTED SENDS"],
	["START DISTRIBUTED SENDS"],
	["START THREAD FUZZER"],
	["STOP THREAD FUZZER"],
	["PAUSE STREAM", parseShard],
	["RECOVER STREAM", parseShard],
	["RESUME STREAM", parseShard],
	["PAUSE MATERIALIZED VIEW", parseView],
	["RESUME MATERIALIZED VIEW", parseView],
	["ABORT MATERIALIZED VIEW", parseView],
	["RECOVER MATERIALIZED VIEW", parseView],
	["SET LOG LEVEL", parseLogLevel],
	["SHOW LOGGERS", nothing],
	["PAUSE TASK", parseTarget],
	["RESUME TASK", parseTarget],
	["EXECUTE TASK", parseTarget],
	["INSTALL PYTHON PACKAGE", parseInstall],
	["UNINSTALL PYTHON PACKAGE", parseUninstall],
	["LIST PYTHON PACKAGES", nothing],
	["END"],
	["UNPAUSE STREAM", parseShard, "RESUME STREAM"],
	["UNPAUSE MATERIALIZED VIEW", parseView, "RESUME MATERIALIZED VIEW"],
	["UNPAUSE TASK", parseTarget, "RESUME TASK"],
];
const commandWords = commands.map(([words, rest, command]) => ({ word: keyword(words), rest, command: command ?? words }));

export const systemRule: Rule<SystemQuery> = rule("SYSTEM query", (parser) => {
	if (!parser.keyword(SYSTEM)) return undefined;
	const found = commandWords.find(({ word }) => parser.keyword(word));
	if (!found?.rest) return undefined;
	const node: SystemQuery = { kind: "system", command: found.command };
	return found.rest(parser, node) ? node : undefined;
});

// BACKUP and RESTORE

const BACKUP = keyword("BACKUP");
const RESTORE = keyword("RESTORE");
const TO = keyword("TO");
const FROM = keyword("FROM");
const AS = keyword("AS");
const INTO = keyword("INTO");
const PARTITION = keyword("PARTITION");
const PARTITIONS = keyword("PARTITIONS");
const SETTINGS = keyword("SETTINGS");
const BASE_BACKUP = keyword("base_backup");

const elementTypes = [
	[keyword("TABLE"), "table"],
	[keyword("DICTIONARY"), "dictionary"],
	[keyword("DATABASE"), "database"],
	[keyword("ALL DATABASES"), "all_databases"],
	[keyword("TEMPORARY TABLE"), "temporary_table"],
	[keyword("ALL TEMPORARY TABLES"), "all_temporary_tables"],
	[keyword("EVERYTHING"), "everything"],
] as const;

/** Reads the name of an element; elements of some types have none. */
function parseElementName(parser: Parser, type: BackupElement["type"]): BackupElement["name"] | undefined {
	if (type === "table" || type === "dictionary") return parsePlainTableName(parser);
	if (type !== "database" && type !== "temporary_table") return {};
	const name = nameRule(parser);
	if (name === undefined) return undefined;
	return type === "database" ? { database: name } : { table: name };
}

function parsePartitions(parser: Parser): Partition[] | undefined {
	if (!parser.keyword(PARTITION) && !parser.keyword(PARTITIONS)) return undefined;
	return parseMany(parser, partitionRule, undefined, false);
}

function parseElement(parser: Parser): BackupElement | undefined {
	const type = elementTypes.find(([word]) => parser.keyword(word))?.[1];
	const name = type && parseElementName(parser, type);
	if (!name) return undefined;
	const element: BackupElement = { type: type!, name };
	let partitions = type === "table" ? parsePartitions(parser) : undefined;
	if (parser.keyword(AS) || parser.keyword(INTO)) {
		const newName = parseElementName(parser, type!);
		if (!newName) return undefined;
		element.newName = newName;
	}
	if (type === "table") partitions ??= parsePartitions(parser);
	if (partitions) element.partitions = partitions;
	return element;
}

/** Reads `SETTINGS a = 1, base_backup = Disk(…)`; the base can stand on either side. */
function parseBackupSettings(parser: Parser, node: BackupQuery): void {
	const start = parser.pos;
	if (!parser.keyword(SETTINGS)) return;
	const found: Pick<BackupQuery, "settings" | "baseBackupName"> = {};
	const parsePart = (parser: Parser): true | undefined => {
		if (!found.settings) {
			const settings = settingsListRule(parser)?.changes;
			if (settings) {
				found.settings = settings;
				return true;
			}
		}
		if (found.baseBackupName || !parser.keyword(BASE_BACKUP) || !parser.token(Token.Equals)) return undefined;
		const base = engineRule(parser);
		if (base) found.baseBackupName = base;
		return base && true;
	};
	if (parseMany(parser, parsePart, undefined, false)) Object.assign(node, found);
	else parser.pos = start;
}

export const backupRule: Rule<BackupQuery> = rule("BACKUP or RESTORE query", (parser) => {
	const isBackup = parser.keyword(BACKUP);
	if (!isBackup && !parser.keyword(RESTORE)) return undefined;
	const elements = parseMany(parser, parseElement, undefined, false);
	if (!elements || !parser.keyword(isBackup ? TO : FROM)) return undefined;
	const backupName = engineRule(parser);
	if (!backupName) return undefined;
	const node: BackupQuery = { kind: isBackup ? "backup" : "restore", elements, backupName };
	parseBackupSettings(parser, node);
	return node;
});
