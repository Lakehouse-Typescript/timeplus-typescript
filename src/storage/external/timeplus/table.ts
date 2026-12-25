import type { NameAndType } from "../../../common/block.ts";
import { bytesToString } from "../../../common/bstr.ts";
import { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { DbError, toDbError } from "../../../common/errors.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { Stage } from "../../../interpreter/query.ts";
import type { SelectQuery } from "../../../parser/ast.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { readTableColumns, writeTableColumns } from "../../../server/wire/table-columns.ts";
import { types } from "../../../types/index.ts";
import { ColumnsDescription } from "../../columns.ts";
import type { Files } from "../../files.ts";
import { describeRemote, type RemoteTableId, shardsOfRemote } from "../../remote/describe.ts";
import { RemoteServers, type RemoteShard } from "../../remote/servers.ts";
import { RemoteTable } from "../../remote/table.ts";
import type { ReadRequest, Sink, TableFeatures } from "../../table.ts";
import type { ExternalSettings } from "../settings.ts";
import { ExternalStream, type ExternalStreamArguments, registerExternalStreamType } from "../stream.ts";
import { addressesOf } from "./hosts.ts";

/** A stream on another server of Timeplus. */

/** What is kept about the stream over there, for a start while the other server is away. */
interface RemoteFacts {
	readonly columns: ColumnsDescription;
	readonly shards: number;
}

function writeFacts(files: Files, path: string, { columns, shards }: RemoteFacts): void {
	const output = new ByteWriter();
	output.varUInt(shards);
	output.text(writeTableColumns(columns));
	files.write(path, output.view());
}

function readFacts(files: Files, path: string): RemoteFacts {
	const input = new ByteReader(files.read(path));
	const shards = input.varUInt();
	const columns = new ColumnsDescription(readTableColumns(bytesToString(input.bytes, input.position, input.end)));
	return { columns, shards };
}

function targetOf(settings: ExternalSettings): RemoteTableId {
	const name = settings.string("stream");
	if (name === "") throw new DbError("INVALID_SETTING_VALUE", "Setting `stream` cannot be empty.");
	return { database: settings.string("db"), name };
}

function hostsOf(settings: ExternalSettings): RemoteShard[] {
	const hosts = settings.string("hosts");
	if (hosts === "") throw new DbError("INVALID_SETTING_VALUE", "Setting `hosts` cannot be empty.");
	const [user, password] = [settings.string("user") || "default", settings.string("password")];
	return addressesOf(hosts, settings.bool("secure")).map((address) => ({ addresses: [{ ...address, user, password, priority: 0 }] }));
}

class TimeplusStream extends ExternalStream {
	readonly kind = "TimeplusExternalStream";
	readonly #remote: RemoteTable;
	/** Forgets what is kept about the stream over there. */
	readonly #forget: () => void;

	private constructor(given: ExternalStreamArguments, target: RemoteTableId, { columns, shards }: RemoteFacts, forget: () => void) {
		const { metadata, settings } = given;
		super({ ...given, metadata: { ...metadata, columns } });
		const parts = Array.from({ length: shards }, (_, i) => ({ number: i + 1, count: shards }));
		// Every host has all shards of its stream.
		const all = hostsOf(settings).flatMap((host) => parts.map((part) => ({ ...host, part })));
		const servers = new RemoteServers(all, settings.bool("secure"));
		this.#remote = new RemoteTable(given.id, columns, { servers, target, anyShard: true });
		this.#forget = forget;
	}

	static async create(given: ExternalStreamArguments): Promise<TimeplusStream> {
		const { id, context, settings, attach } = given;
		const target = targetOf(settings);
		const servers = new RemoteServers(hostsOf(settings), settings.bool("secure"));
		const { files } = context.engine;
		const folder = `cache/external_streams/${id.uuid}`;
		const path = `${folder}/metadata`;
		const log = (level: "error" | "warning", message: string): void => context.engine.log(level, "TimeplusExternalStream", message);
		const make = (facts: RemoteFacts): TimeplusStream => new TimeplusStream(given, target, facts, () => files.remove(folder));

		if (attach && files.exists(path)) {
			try {
				return make(readFacts(files, path));
			} catch (error) {
				log("warning", `Failed to load cached remote stream metadata, will try fetch from remote, error: ${toDbError(error).message}`);
			}
		}
		try {
			const facts = { columns: await describeRemote(servers, target, context), shards: await shardsOfRemote(servers, target, context) };
			files.makeFolder(folder);
			writeFacts(files, path, facts);
			return make(facts);
		} catch (error) {
			if (!attach) throw error;
			// The server has to start even so. A stream has at least one column, so this one tells what is wrong.
			const comment = `Failed to get structure of remote stream: ${toDbError(error).message}`;
			log("error", comment);
			return make({ columns: new ColumnsDescription([{ name: "_error", type: types.string, comment }]), shards: 1 });
		}
	}

	override get features(): TableFeatures {
		return { ...super.features, final: true, dynamicSubcolumns: true, remote: true };
	}

	override get virtuals(): readonly NameAndType[] {
		return this.#remote.virtuals;
	}

	override stage(wanted: Stage, query: SelectQuery, context: QueryContext): Stage {
		return this.#remote.stage(wanted, query, context);
	}

	override read(request: ReadRequest): Promise<PlanStep> {
		return this.#remote.read(request);
	}

	override write(context: QueryContext): Promise<Sink> {
		return this.#remote.write(context);
	}

	override optimize(): boolean {
		throw new DbError("NOT_IMPLEMENTED", "Method optimize is not supported by storage Distributed");
	}

	override shutdown(dropping?: boolean): void {
		if (dropping) this.#forget();
	}
}

registerExternalStreamType("timeplus", { findsColumns: true, create: (given) => TimeplusStream.create(given) });
