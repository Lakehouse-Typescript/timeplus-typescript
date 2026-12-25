import type { Value } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { SipHash } from "../../common/hash/index.ts";
import { nodeModule } from "../../common/node.ts";
import { settingInfo } from "../../common/settings.ts";
import { NO_UUID } from "../../common/uuid.ts";
import { EDITION, REVISION, VERSION } from "../../common/version.ts";
import { parseValue } from "../../interpreter/convert-value.ts";
import { literalType } from "../../interpreter/literal.ts";
import type { Catalog } from "../../storage/catalog.ts";
import { ArrayType, type DataType, isStringOrFixedString, parseType, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { ArgumentInfo, FunctionContext, FunctionDefinition } from "../function.ts";
import type { DomainList } from "./domain-lists.ts";

/** Functions that tell about the server, the connection and the user. */

/** Free and total bytes of a disk. */
export interface DiskSpace {
	readonly available: number;
	/** Bytes that are free and that no running merge has claimed. */
	readonly unreserved: number;
	readonly capacity: number;
}

/** What a server knows about itself. What is left out has a value that suits an engine without a server. */
export interface ServerFacts {
	readonly hostName?: string;
	/** The name with its domain. */
	readonly fullHostName?: string;
	readonly displayName?: string;
	readonly nodeId?: number;
	/** How often the server was started. */
	readonly nodeEpoch?: number;
	/** Text of the uuid that a server gives itself when it first starts. */
	readonly uuid?: string;
	readonly buildId?: string;
	readonly osVersion?: string;
	readonly tcpPort?: number;
	/** Ports by the name of their setting, such as `http_port`. */
	readonly ports?: ReadonlyMap<string, number>;
	/** The lists in `top_level_domains_lists` of the configuration, by name. */
	readonly domainLists?: ReadonlyMap<string, DomainList>;
	readonly macros?: ReadonlyMap<string, string>;
	/** The files with the messages of the server, by the names of the streams in `system` that read them. */
	readonly logFiles?: ReadonlyMap<string, string>;
	/** Milliseconds since 1970 when the engine started. */
	readonly startTime?: number;
	/** Space of the disk with a name; undefined if there is no such disk. */
	disk?(name: string): DiskSpace | undefined;
	/** The folder that the function `file` reads from, `user_files_path` in the configuration. */
	readonly userFilesPath?: string;
	/** Reads a file of the user, for a server that does not keep them on a disk. */
	readonly readUserFile?: ((path: string) => Uint8Array | undefined) | undefined;
	/** Writes a line with the level `trace`. */
	log?(message: string): void;
	/** Host names of an ip address. Absent unless the server allows to ask for them. */
	namesOfAddress?(address: string): readonly string[];
}

/** Where a query comes from. */
export interface QueryOrigin {
	readonly initialQueryId?: string;
	readonly connectionId?: number;
	readonly currentRoles?: readonly string[];
	readonly enabledRoles?: readonly string[];
	readonly defaultRoles?: readonly string[];
	readonly currentProfiles?: readonly string[];
	readonly enabledProfiles?: readonly string[];
	readonly defaultProfiles?: readonly string[];
	/** Counted from 1 in a query that a `distributed` stream sent here. */
	readonly shardNumber?: number;
	readonly shardCount?: number;
	/** How many servers have passed the query on. */
	readonly distributedDepth?: number;
}

declare module "../function.ts" {
	interface FunctionServices {
		readonly server?: ServerFacts;
	}
	interface FunctionContext {
		readonly origin?: QueryOrigin | undefined;
		readonly catalog?: Catalog;
	}
}

const loadTime = Date.now();
const strings = new ArrayType(types.string);

export const factsOf = ({ services }: FunctionContext): ServerFacts => services?.server ?? {};
const hostName = (facts: ServerFacts) => facts.hostName ?? nodeModule("node:os")?.hostname() ?? "localhost";
export const fullHostName = (facts: ServerFacts) => facts.fullHostName ?? hostName(facts);

function osVersion(facts: ServerFacts): string {
	const os = nodeModule("node:os");
	return facts.osVersion ?? (os ? `${os.type()} ${os.release()}` : "");
}

/** There is no linker that makes an id, so it is a hash of the version. */
function usualBuildId(): string {
	const hash = new SipHash();
	hash.updateText(`${VERSION} ${EDITION}`);
	const words = new Int32Array(4);
	hash.finish128(words);
	return Array.from(words, (word) => (word >>> 0).toString(16).padStart(8, "0").toUpperCase()).join("");
}

const sorted = (names: readonly string[] | undefined) => [...(names ?? [])].sort();

/** Functions without arguments: names, type and value. */
const constants: Record<string, readonly [type: DataType, value: (facts: ServerFacts, context: FunctionContext) => Value]> = {
	version: [types.string, () => VERSION],
	revision: [types.uint32, () => REVISION],
	edition: [types.string, () => EDITION],
	build_id: [types.string, (facts) => facts.buildId ?? usualBuildId()],
	hostname: [types.string, hostName],
	node_id: [types.uint64, (facts) => BigInt(facts.nodeId ?? 1)],
	node_epoch: [types.uint64, (facts) => BigInt(facts.nodeEpoch ?? 1)],
	tcp_port: [types.uint16, (facts) => facts.tcpPort ?? 0],
	uptime: [types.uint32, (facts) => Math.floor((Date.now() - (facts.startTime ?? loadTime)) / 1000)],
	boot_time: [parseType("datetime64(3, 'UTC')"), (facts) => BigInt(facts.startTime ?? loadTime)],
	get_os_kernel_version: [types.string, osVersion],
	"current_database database": [types.string, (_, context) => context.currentDatabase],
	"current_user user": [types.string, (_, context) => context.currentUser],
	query_id: [types.string, (_, context) => context.queryId],
	initial_query_id: [types.string, (_, context) => context.origin?.initialQueryId ?? context.queryId],
	current_roles: [strings, (_, { origin }) => sorted(origin?.currentRoles)],
	enabled_roles: [strings, (_, { origin }) => sorted(origin?.enabledRoles)],
	default_roles: [strings, (_, { origin }) => sorted(origin?.defaultRoles)],
	current_profiles: [strings, (_, { origin }) => [...(origin?.currentProfiles ?? [])]],
	enabled_profiles: [strings, (_, { origin }) => [...(origin?.enabledProfiles ?? ["default"])]],
	default_profiles: [strings, (_, { origin }) => [...(origin?.defaultProfiles ?? [])]],
	shard_num: [types.uint32, (_, { origin }) => origin?.shardNumber ?? 0],
	shard_count: [types.uint32, (_, { origin }) => origin?.shardCount ?? 0],
	tid: [types.uint64, () => 1n],
	has_thread_fuzzer: [types.uint8, () => 0],
	"server_uuid node_uuid": [types.uuid, (facts) => parseValue(facts.uuid ?? NO_UUID, types.uuid)],
};

/** Names that have to be written in small letters. */
const exactConstants: typeof constants = {
	display_name: [types.string, (facts) => facts.displayName ?? fullHostName(facts)],
	connection_id: [types.uint64, (_, { origin }) => BigInt(origin?.connectionId ?? 0)],
};

/** Functions that answer for the query and not for the server. */
const ofQuery = /^(current_|enabled_|default_|(initial_)?query_id|connection_id)/;

const changing = { deterministic: false, cheap: true } as const;

for (const [table, anyCase] of [
	[constants, true],
	[exactConstants, false],
] as const) {
	for (const [names, [type, value]] of Object.entries(table)) {
		const [name, ...aliases] = names.split(" ") as [string, ...string[]];
		register({
			name,
			aliases,
			anyCase,
			exactNames: ["node_uuid"],
			arity: 0,
			...changing,
			ofServer: !ofQuery.test(name),
			returnType: () => type,
			execute: (_args, _type, rows, context) => type.constant(value(factsOf(context), context), rows),
		});
	}
}

for (const name of ["fqdn", "full_host_name"]) {
	register({
		name,
		foldable: false,
		anyCase: name !== "fqdn",
		arity: 0,
		...changing,
		returnType: () => types.string,
		execute: (_args, type, rows, context) => type.constant(fullHostName(factsOf(context)), rows).full(),
	});
}

/** The text of an argument that has to be a constant, for functions that take the name of something. */
function nameArgument(name: string, { type, constant }: ArgumentInfo): string {
	const message = `The argument of function ${name} should be a constant string with the name of a setting`;
	if (type.id !== "string") throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
	if (!constant) throw new DbError("ILLEGAL_COLUMN", message);
	return constant.get(0) as string;
}

/** The type and the value of a setting. Numbers have the smallest type that holds them. */
function settingValue(name: string, { settings }: FunctionContext): { type: DataType; value: Value } {
	if (!settings.has(name)) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
	const info = settingInfo(name);
	const text = settings.string(name);
	const integer = (type: "uint64" | "int64", value: bigint) => {
		const smallest = literalType({ type, value });
		return { type: smallest, value: smallest.name.endsWith("64") ? value : Number(value) };
	};
	switch (info?.type) {
		case "Bool":
			return { type: types.bool, value: settings.bool(name) ? 1 : 0 };
		case "MaxThreads":
			return integer("uint64", BigInt(settings.number(name)));
		case "UInt64":
		case "Seconds":
		case "Milliseconds":
			return integer("uint64", BigInt(/^\d+$/.test(text) ? text : Math.trunc(Number(text))));
		case "Int64":
			return integer("int64", BigInt(/^-?\d+$/.test(text) ? text : Math.trunc(Number(text))));
		case "Float":
			return { type: types.float64, value: Number(text) };
		default:
			return { type: types.string, value: text };
	}
}

register(
	{
		name: "get_setting",
		arity: 1,
		...changing,
		returnType: ([arg], context) => settingValue(nameArgument("get_setting", arg!), context).type,
		execute([arg], type, rows, context) {
			return type.constant(settingValue(arg!.column.get(0) as string, context).value, rows);
		},
	},
	{
		name: "get_server_port",
		arity: 1,
		...changing,
		returnType([arg], context) {
			portNumber(nameArgument("get_server_port", arg!), context);
			return types.uint16;
		},
		execute: ([arg], type, rows, context) => type.constant(portNumber(arg!.column.get(0) as string, context), rows),
	},
	{
		name: "get_macro",
		arity: 1,
		ownConstants: true,
		...changing,
		cheap: false,
		returnType([arg]) {
			if (arg!.type.id === "string") return types.string;
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "The argument of function get_macro must have string type");
		},
		execute([arg], type, rows, context) {
			if (!arg!.column.isConst) throw new DbError("ILLEGAL_COLUMN", "The argument of function get_macro must be constant string");
			const name = arg!.column.get(0) as string;
			const value = factsOf(context).macros?.get(name);
			if (value === undefined) throw new DbError("SYNTAX_ERROR", `No macro ${name} in config`);
			return type.constant(value, rows);
		},
	},
);

function portNumber(name: string, context: FunctionContext): number {
	const port = factsOf(context).ports?.get(name);
	if (port === undefined) throw new DbError("BAD_GET", `There is no port named ${name}`);
	return port;
}

/** Answers for clients that take the server for MySQL. */
const globalVariables: Record<string, readonly [DataType, Value]> = {
	max_allowed_packet: [types.int32, 67108864],
	version: [types.string, "5.7.30"],
	version_comment: [types.string, ""],
	transaction_isolation: [types.string, "READ-UNCOMMITTED"],
};
const globalVariable = (name: string) => (Object.hasOwn(globalVariables, name) ? globalVariables[name]! : ([types.int32, 0] as const));

register({
	name: "global_variable",
	arity: 1,
	cheap: true,
	returnType([arg]) {
		const { type, constant } = arg!;
		if (type.id !== "string" || !constant)
			throw new DbError("BAD_ARGUMENTS", "Argument of function global_variable must be constant string");
		return globalVariable((constant.get(0) as string).toLowerCase())[0];
	},
	execute: ([arg], type, rows) => type.constant(globalVariable((arg!.column.get(0) as string).toLowerCase())[1], rows),
});

/** Space of the disk where the program runs, if there is one. */
function ownDisk(name: string): DiskSpace | undefined {
	if (name !== "default") return undefined;
	const { bavail = 0, blocks = 0, bsize = 0 } = nodeModule("node:fs")?.statfsSync(".") ?? {};
	return { available: bavail * bsize, unreserved: bavail * bsize, capacity: blocks * bsize };
}

function filesystem(name: string, part: keyof DiskSpace): FunctionDefinition {
	const space = (disk: string, facts: ServerFacts) => {
		const found = facts.disk ? facts.disk(disk) : ownDisk(disk);
		if (!found) throw new DbError("UNKNOWN_DISK", `Unknown disk name ${disk} while execute function ${name}`);
		return BigInt(Math.trunc(found[part]));
	};
	return {
		name,
		deterministic: false,
		returnType(args) {
			if (args.length > 1) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Arguments size of function ${name} should be 0 or 1`);
			if (args[0] && !isStringOrFixedString(args[0].type))
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Arguments of function ${name} should be string or fixed_string`);
			return types.uint64;
		},
		execute([disk], type, rows, context) {
			const facts = factsOf(context);
			if (!disk) return type.constant(space("default", facts), rows);
			if (disk.type.id !== "string") {
				const { name: typeName } = disk.type;
				throw new DbError("ILLEGAL_COLUMN", `Illegal column ${typeName} of argument of function ${name}`);
			}
			return type.columnOf(Array.from({ length: rows }, (_, row) => space(disk.column.get(row) as string, facts)));
		},
	};
}

register(
	filesystem("filesystem_available", "available"),
	filesystem("filesystem_unreserved", "unreserved"),
	filesystem("filesystem_capacity", "capacity"),
);

const thisHost = /^(|localhost|127\.\d+\.\d+\.\d+|::1|\[::1\](:\d+)?)$/;
const positions = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth"];

register({
	name: "has_column_in_table",
	deterministic: false,
	returnType(args) {
		if (args.length < 3 || args.length > 6)
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Invalid number of arguments for function has_column_in_table");
		const wrong = args.findIndex(({ type, constant }) => type.id !== "string" || !constant);
		if (wrong >= 0) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${positions[wrong]} argument for function has_column_in_table must be const String.`);
		}
		return types.uint8;
	},
	ownConstants: true,
	execute(args, type, rows, context) {
		const texts = args.map(({ column }) => column.get(0) as string);
		const [database, name, column] = texts.slice(-3) as [string, string, string];
		const host = texts.length > 3 ? texts[0]!.replace(/(?<=^[^:]*):\d+$/, "") : "";
		if (name === "") throw new DbError("UNKNOWN_STREAM", "Stream name is empty");
		if (!thisHost.test(host) && host !== hostName(factsOf(context))) {
			throw new DbError("NOT_IMPLEMENTED", `Cannot ask ${host} for columns while a query runs`);
		}
		const found = context.catalog?.get({ database, name }).metadata.columns.get(column);
		return type.constant(found && found.defaultKind !== "alias" ? 1 : 0, rows);
	},
});
