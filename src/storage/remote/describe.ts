import type { Block } from "../../common/block.ts";
import { type DbError, toDbError } from "../../common/errors.ts";
import { NetError } from "../../common/remote-errors.ts";
import { VERSION } from "../../common/version.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { backQuoteIfNeeded, parseExpression, parseStatement } from "../../parser/index.ts";
import { parseType } from "../../types/index.ts";
import { type ColumnDescription, ColumnsDescription, type DefaultKind } from "../columns.ts";
import { isMaterializedView } from "../view-kinds.ts";
import type { RemoteServers } from "./servers.ts";

/** What other servers say about a table. */

export interface RemoteTableId {
	readonly database: string;
	readonly name: string;
}

const nameOf = ({ database, name }: RemoteTableId): string => `${database && `${backQuoteIfNeeded(database)}.`}${backQuoteIfNeeded(name)}`;

function columnsOf({ columns, rows }: Block): ColumnDescription[] {
	const [names, typeNames, kinds, defaults] = columns.map(
		({ column }) =>
			(row: number) =>
				column.get(row) as string,
	);
	return Array.from({ length: rows }, (_, row) => {
		const kind = kinds!(row);
		return {
			name: names!(row),
			type: parseType(typeNames!(row)),
			comment: "",
			...(kind && { defaultKind: kind.toLowerCase() as DefaultKind, defaultExpression: parseExpression(defaults!(row)) }),
		};
	});
}

const isNetworkError = ({ codeName }: DbError): boolean =>
	["ALL_CONNECTION_TRIES_FAILED", "DNS_ERROR", "NETWORK_ERROR", "SOCKET_TIMEOUT"].includes(codeName);

/** Asks one shard after the other for the columns of a table. */
export async function describeRemote(servers: RemoteServers, target: RemoteTableId, context: QueryContext): Promise<ColumnsDescription> {
	const failures: string[] = [];
	for (const shard of servers.shards) {
		const found: ColumnDescription[] = [];
		try {
			for await (const block of servers.query(shard, `DESC STREAM ${nameOf(target)}`, context)) found.push(...columnsOf(block));
			if (found.length > 0) return new ColumnsDescription(found);
		} catch (thrown) {
			const error = toDbError(thrown);
			if (error.codeName === "UNKNOWN_STREAM" || error.codeName === "UNKNOWN_DATABASE") {
				const { host, port } = shard.addresses[0]!;
				const reason = `There is no stream \`${target.database || "default"}\`.\`${target.name}\` on server: ${host}:${port}`;
				const failure = new NetError(
					"ALL_CONNECTION_TRIES_FAILED",
					`All connection tries failed. usable_count=0 min_entries=1 Log: \n\n${reason}\n\n`,
				);
				failures.push(`${failure.display()} (version ${VERSION})\n`);
			} else if (isNetworkError(error)) failures.push(`${error.display()} (version ${VERSION})\n`);
			else throw error;
		}
	}
	throw new NetError("NO_REMOTE_SHARD_AVAILABLE", `All attempts to get stream structure failed. Log: \n\n${failures.join("")}\n`);
}

/** The number of shards of a stream on another server. Other tables count as one. */
export async function shardsOfRemote(servers: RemoteServers, target: RemoteTableId, context: QueryContext): Promise<number> {
	const [shard] = servers.shards;
	let text = "";
	for await (const { columns } of servers.query(shard!, `SHOW CREATE ${nameOf(target)}`, context))
		text = columns[0]!.column.get(0) as string;
	const statement = parseStatement(text);
	if (statement.kind !== "create") return 1;
	const { object, to, storage, storageSettings } = statement;
	if (isMaterializedView(object)) {
		if (to) return shardsOfRemote(servers, { database: to.database ?? target.database, name: to.table }, context);
		const setting = storageSettings?.find(({ name }) => name === "shards")?.value;
		return setting && "value" in setting ? Number(setting.value) : 1;
	}
	const [count] = storage?.engine?.name === "Stream" ? storage.engine.args : [];
	return count?.kind === "literal" && "value" in count.value ? Number(count.value.value) : 1;
}
