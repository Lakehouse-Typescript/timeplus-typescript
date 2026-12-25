import { cpus, totalmem } from "node:os";
import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { VERSION } from "../../common/version.ts";
import type { TableExpression } from "../../parser/ast.ts";
import { walk } from "../../parser/index.ts";
import type { Files } from "../../storage/files.ts";
import { MaterializedViewTable } from "../../storage/matview/table.ts";
import { MergeTreeTable } from "../../storage/mergetree/table.ts";
import { StreamTable } from "../../storage/stream/table.ts";
import { fullPath } from "../../storage/system/catalog-items.ts";
import { nameOf, type Table, type TableId } from "../../storage/table.ts";
import { errorText } from "../error-text.ts";
import { checkSchema, type Json, textOf } from "./json.ts";
import type { Answer, RestRequest } from "./request.ts";

/** What the server tells about itself, and about the streams that it has. */

const sameText = (body: Json, status = 200): Answer => ({ status, body });

export const ping = (): Answer => sameText('{"status":"UP"}');

export function serverInfo({ context }: RestRequest): Answer {
	const cores = cpus().length;
	return sameText({
		build: { name: "proton", version: `v${VERSION}`, edition: "oss", time: "", commit_sha: "" },
		server: {
			uuid: context.services.server?.uuid,
			num_of_physical_cpu_cores: cores,
			num_of_logical_cpu_cores: cores,
			memory_amount: totalmem(),
		},
	});
}

/** There is no Python. */
export const pythonStatus = (): Answer => sameText({ initialized: false });
const noPython = "Embedded Python interpreter is not initialized or the initialization failed";
export const pythonPackages = (request: RestRequest): Answer => request.refuse(2004, `Failed to list Python packages: ${noPython}`, 503);

/** There is no cluster. */
export const clusterInfo = (request: RestRequest): Answer => request.refuse("UNSUPPORTED", "Internal server error", 500);

export const apiDescriptions = (request: RestRequest): Answer =>
	request.refuse(
		"RESOURCE_NOT_FOUND",
		"The proton-spec file : '' could not be found, please keep it consistent with the proton-server path",
		404,
	);

/** Our queries have no numbers for each of their processors. */
export async function pipelineMetrics(request: RestRequest): Promise<Answer> {
	const payload = await request.payload();
	return (
		request.refuseIf(checkSchema({ required: { query_id: "string" } }, payload)) ??
		request.refuse("BAD_REQUEST_PARAMETER", "Query Not Found", 404, textOf(payload.query_id))
	);
}

/** Answers with the text of an error that something ends with. */
async function guarded(request: RestRequest, body: () => Json): Promise<Answer> {
	try {
		return sameText(body());
	} catch (thrown) {
		const error = toDbError(thrown);
		return request.refuse(error.code, decodeUtf8(errorText(error)));
	}
}

/** One database if there is a name, or else all of them, and only the tables with a name if there is one. */
function* tablesOf({ context: { catalog } }: RestRequest, database: string, name: string): Generator<Table, void> {
	const databases = database === "" ? catalog.databases() : [catalog.getDatabase(encodeUtf8(database))];
	for (const { tableNames, table } of [...databases].map((found) => ({ tableNames: found.tableNames(), table: found.table.bind(found) }))) {
		for (const own of tableNames) {
			const found = name === "" || own === encodeUtf8(name) ? table(own) : undefined;
			if (found) yield found;
		}
	}
}

// ---- Space on the disk

interface StreamSpace {
	readonly id: TableId;
	streamingBytes: number;
	readonly streamingPaths: string[];
	historicalBytes: number;
	readonly historicalPaths: string[];
}

function folderSize(files: Files, path: string): number {
	if (!files.isFolder(path)) return files.exists(path) ? files.size(path) : 0;
	return files.list(path).reduce((sum, name) => sum + folderSize(files, `${path}/${name}`), 0);
}

/** Engines whose streams are counted even if they have no data. */
const counted: ReadonlySet<string> = new Set(["Null", "View", "MaterializedView", "Stream", "ExternalStream", "ExternalTable", "Random"]);

function spaceOf(table: Table, files: Files): StreamSpace | undefined {
	const space: StreamSpace = { id: table.id, streamingBytes: 0, streamingPaths: [], historicalBytes: 0, historicalPaths: [] };
	const addParts = (parts: MergeTreeTable | undefined): void => {
		if (!parts) return;
		space.historicalBytes += parts.totalBytes();
		space.historicalPaths.push(`${fullPath(files, parts.dataPath)}/`);
	};
	const source = table instanceof MaterializedViewTable ? table.inner : table;
	if (source instanceof MergeTreeTable) addParts(source);
	else if (source instanceof StreamTable) {
		for (const { log, storage } of source.shards) {
			space.streamingBytes += folderSize(files, log.folder);
			space.streamingPaths.push(fullPath(files, log.folder));
			addParts(storage);
		}
	} else if (!counted.has(table.engine)) return undefined;
	return space;
}

const usedBy = ({ streamingBytes, historicalBytes }: StreamSpace): number => streamingBytes + historicalBytes;

function describeSpace(space: StreamSpace, isSimple: boolean): Json {
	if (isSimple) return { bytes_on_disk: usedBy(space) };
	return new Map<string, Json>([
		["streaming_data_bytes", space.streamingBytes],
		["streaming_data_paths", space.streamingPaths],
		["historical_data_bytes", space.historicalBytes],
		["historical_data_paths", space.historicalPaths],
	]);
}

const notFound = (message: string): DbError => new DbError("RESOURCE_NOT_FOUND", message);

export function storageInfo(request: RestRequest): Promise<Answer> {
	const { path, context, id } = request;
	const { files } = context.engine;
	const [database, stream] = [path.get("database") ?? "", path.get("stream") ?? ""];
	return guarded(request, () => {
		const exists = database === "" || context.catalog.database(encodeUtf8(database)) !== undefined;
		const spaces = [...(exists ? tablesOf(request, database, stream) : [])].flatMap((table) => spaceOf(table, files) ?? []);
		if (spaces.length === 0 && stream !== "") throw notFound("Failed to list streams in streaming store: NotFound: ");
		if (spaces.length === 0 && database !== "") {
			throw notFound(`Failed to get stats info for namespace '${encodeUtf8(database)}' in streaming store`);
		}
		const isOrdered = request.flag("sort", true);
		if (isOrdered) spaces.sort((a, b) => usedBy(b) - usedBy(a));
		const isSimple = request.flag("simple", false);
		const streams = new Map(spaces.map((space) => [decodeUtf8(nameOf(space.id)), describeSpace(space, isSimple)]));
		const [total, free] = [files.capacity(), files.free()];
		const data = new Map<string, Json>([
			["total_disk_space", total],
			["total_available_disk_space", free],
			["total_bytes_on_disk", database === "" ? total - free : spaces.reduce((sum, space) => sum + usedBy(space), 0)],
			["streams", isOrdered ? streams : Object.fromEntries(streams)],
		]);
		return new Map<string, Json>([
			["request_id", id],
			["data", data],
		]);
	});
}

// ---- Which streams need which others

interface Relation {
	readonly from: Table | TableId;
	readonly to: Table | TableId;
}

/** The tables in the query of a view, each as often as it is there. */
function sourcesOf(table: Table): TableId[] {
	const { select } = table.metadata;
	const sources: TableId[] = [];
	if (!select) return sources;
	walk(select, (node) => {
		const [name, database] = node.kind === "table_expression" ? ((node as TableExpression).table?.parts.toReversed() ?? []) : [];
		if (name !== undefined && database !== undefined) sources.push({ database, name });
		return undefined;
	});
	return sources;
}

export function dependencies(request: RestRequest): Promise<Answer> {
	const { path, context, id } = request;
	const [database, stream] = [path.get("database") ?? "", path.get("stream") ?? ""];
	const nameIn = (item: Table | TableId): string => decodeUtf8(nameOf("id" in item ? item.id : item));
	const typeOf = (item: Table | TableId): string => ("id" in item ? item : context.catalog.find(item))?.engine ?? "Unknown";
	return guarded(request, () => {
		const needs: Relation[] = [];
		const flows: Relation[] = [];
		const seen = new Set<string>();
		let tables = [...tablesOf(request, database, "")];
		while (tables.length > 0) {
			const next = new Map<string, Table>();
			for (const table of tables) seen.add(nameIn(table));
			for (const table of tables) {
				const add = (other: TableId, isSource: boolean): void => {
					needs.push({ from: table, to: other });
					flows.push(isSource ? { from: other, to: table } : { from: table, to: other });
					const found = context.catalog.find(other);
					if (found && !seen.has(nameIn(other))) next.set(nameIn(other), found);
				};
				for (const source of sourcesOf(table)) add(source, true);
				if (table instanceof MaterializedViewTable && !table.hasInner && table.isReady) add(table.target().id, false);
			}
			tables = [...next.values()];
		}
		const asked = stream === "" ? undefined : nameIn({ database: encodeUtf8(database), name: encodeUtf8(stream) });
		const describe = (relations: readonly Relation[]): Json =>
			relations
				.filter(({ from, to }) => asked === undefined || nameIn(from) === asked || nameIn(to) === asked)
				.map(({ from, to }) => {
					return new Map([
						["from", nameIn(from)],
						["from_type", typeOf(from)],
						["to", nameIn(to)],
						["to_type", typeOf(to)],
					]);
				});
		const data = new Map([
			["dependencies", describe(needs)],
			["data_flow", describe(flows)],
		]);
		return new Map<string, Json>([
			["request_id", id],
			["data", data],
		]);
	});
}
