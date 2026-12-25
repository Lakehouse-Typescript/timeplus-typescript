import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { evaluateOrName, stringArgument } from "../../interpreter/evaluate.ts";
import type { Expression, FunctionCall } from "../../parser/ast.ts";
import { collectionName } from "../named-collections.ts";
import { expandAddresses, nativePort, parseAddress } from "../remote/addresses.ts";
import { describeRemote } from "../remote/describe.ts";
import { RemoteServers } from "../remote/servers.ts";
import { RemoteTable } from "../remote/table.ts";
import type { TableId } from "../table.ts";
import { findTableFunction, registerTableFunctions, type TableFunction } from "./registry.ts";
import { functionId } from "./simple.ts";

const wrongCount = (name: string): DbError =>
	new DbError(
		"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
		`Function '${name}' requires from 2 to 6 parameters: <addresses pattern>, <name of remote database>, <name of remote table> [, username[, password], sharding_key]`,
	);

const literalText = (node: Expression | undefined): string | undefined =>
	node?.kind === "literal" && node.value.type === "string" ? node.value.value : undefined;

const isTableFunction = (node: Expression | undefined): boolean => node?.kind === "function" && findTableFunction(node.name) !== undefined;

interface RemoteArguments {
	readonly addresses: string;
	readonly target: TableId;
	readonly user: string;
	readonly password: string;
	readonly shardingKey?: Expression | undefined;
}

/** Proton does not get along with table functions on other servers either. */
const noFunctions = (): DbError => new DbError("UNKNOWN_STREAM", "Both stram name and UUID are empty");

async function readArguments({ name, args }: FunctionCall, context: QueryContext): Promise<RemoteArguments> {
	if (args.length < 2 || args.length > 6) throw wrongCount(name);
	const rest = [...args];
	const addresses = literalText(rest.shift());
	if (addresses === undefined) throw new DbError("BAD_ARGUMENTS", "Hosts pattern must be string literal (in single quotes).");
	if (isTableFunction(rest[0])) throw noFunctions();
	const first = await stringArgument(rest.shift()!, "database", context);
	const dot = first.indexOf(".");
	let target = { database: first.slice(0, Math.max(0, dot)), name: first.slice(dot + 1) };
	if (target.database === "") {
		const table = rest.shift();
		if (!table) throw wrongCount(name);
		target = { database: target.name, name: await stringArgument(table, "table", context) };
	}
	const user = literalText(rest[0]);
	if (user !== undefined) rest.shift();
	const password = user === undefined ? undefined : literalText(rest[0]);
	if (password !== undefined) rest.shift();
	const shardingKey = rest.shift();
	if (rest.length > 0) throw wrongCount(name);
	return { addresses, target, user: user ?? "default", password: password ?? "", shardingKey };
}

/** The arguments of a named collection, with those that follow it in their places. */
async function readCollection({ args }: FunctionCall, context: QueryContext): Promise<RemoteArguments | undefined> {
	const collection = context.engine.namedCollections.find(collectionName(args) ?? "");
	if (!collection) return undefined;
	const names = ["host", "port", "user", "password", "quota_key", "database", "table", "collection", "schema", "addresses_expr"];
	const values = new Map(names.map((name) => [name, collection.get(name) ?? ""]));
	const both = "Cannot have `addresses_expr` and `host`, `port` in configuration at the same time";
	if (values.get("addresses_expr") && values.get("host")) throw new DbError("BAD_ARGUMENTS", both);
	const hasPlace = values.get("addresses_expr") || (values.get("host") && values.get("port"));
	if (args.length === 1 && !(hasPlace && values.get("database") && (values.get("table") || values.get("collection")))) {
		throw new DbError(
			"BAD_ARGUMENTS",
			"Named collection of connection parameters is missing some of the parameters and no key-value arguments are added",
		);
	}
	let shardingKey: Expression | undefined;
	for (const node of args.slice(1)) {
		const [key, value] = node.kind === "function" && node.name === "equals" ? node.args : [];
		if (key?.kind !== "identifier" || !value) throw new DbError("BAD_ARGUMENTS", "Expected key-value defined argument");
		const name = key.parts.join(".");
		if (name === "sharding_key") shardingKey = value;
		else if (name === "database" && isTableFunction(value)) throw noFunctions();
		else if (names.includes(name)) {
			const literal = await evaluateOrName(value, context);
			values.set(name, "value" in literal ? String(literal.value) : "");
		} else throw new DbError("BAD_ARGUMENTS", `Unexpected key-value argument.Got: ${name}, but expected: sharding_key`);
	}
	const [host = "", port = ""] = [values.get("host"), values.get("port")];
	return {
		addresses: values.get("addresses_expr") || (port && port !== "0" ? `${host}:${port}` : host),
		target: { database: values.get("database")!, name: values.get("table") || values.get("collection")! },
		user: values.get("user")!,
		password: values.get("password")!,
		shardingKey,
	};
}

const remote = (name: string, isSecure: boolean): TableFunction => ({
	name,
	async execute(call, context) {
		// Messages have the same name for both.
		const { addresses, target, user, password, shardingKey } =
			(await readCollection(call, context)) ?? (await readArguments({ ...call, name: "remote" }, context));
		const most = context.settings.number("table_function_remote_max_addresses");
		const shards = expandAddresses(addresses, ",", most).map((shard) => ({
			addresses: expandAddresses(shard, "|", most).map((address) => ({
				...parseAddress(address, nativePort(isSecure)),
				user,
				password,
				priority: 0,
			})),
		}));
		if (target.name === "") throw new DbError("BAD_ARGUMENTS", "The name of remote table cannot be empty");
		const servers = new RemoteServers(shards, isSecure);
		return new RemoteTable(functionId(call), await describeRemote(servers, target, context), { servers, target, shardingKey });
	},
});

registerTableFunctions(remote("remote", false), remote("remote_secure", true));
