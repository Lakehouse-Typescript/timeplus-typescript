import { createDatabase, dropDatabase, listDatabases } from "./databases.ts";
import { apiDescriptions, clusterInfo, dependencies, ping, pipelineMetrics, serverInfo, storageInfo } from "./information.ts";
import { ingest, ingestRaw } from "./ingest.ts";
import { listInputs } from "./inputs.ts";
import { getLogLevels, setLogLevel } from "./log-level.ts";
import { installPackages, listPackages, pythonStatus, uninstallPackage } from "./python.ts";
import type { RestHandler } from "./request.ts";
import { search } from "./search.ts";
import { analyzeQuery, formatQuery } from "./sql.ts";
import { changeStream, createExternalStream, createRawStore, createStream, dropStream, listRawStores, listStreams } from "./streams.ts";
import { createFunction, dropFunction, getFunctions } from "./udfs.ts";

/** Which handler answers which request. The patterns are those of Proton, so that the same requests are unknown. */

type Handlers = Readonly<Record<string, RestHandler>>;

const params = String.raw`(?:\?[\w\-=&#]+)?`;
const mode = String.raw`(?:\?mode=\w+)?`;
const stream = String.raw`(?<stream>[_%.\-\w]+)`;
const database = String.raw`(?<database>\w+)`;
const encodedDatabase = String.raw`(?<database>[%\w]+)`;

/** Nothing, a database, or a database and a stream. */
const place = `(?:/?${params}|/${encodedDatabase}(?:/?${params}|/${stream}${params}))`;

const streamHandlers: Handlers = { PATCH: changeStream, DELETE: dropStream };

const table: readonly (readonly [path: string, handlers: Handlers])[] = [
	[`v1/ingest/streams/${stream}${mode}`, { POST: ingest }],
	[`v2/ingest/${database}/streams/${stream}${mode}`, { POST: ingest }],
	[`v1/ingest/rawstores/${stream}${mode}`, { POST: ingestRaw }],
	[`v1/search${params}`, { POST: search }],
	["v1/pipeline_metrics", { POST: pipelineMetrics }],
	[`v1/ddl/streams${place}`, { GET: listStreams }],
	["v1/ddl/streams(?:[^/]*)", { POST: createStream }],
	[`v1/ddl/streams/${stream}${params}`, streamHandlers],
	[`v2/ddl/${encodedDatabase}/streams/?${params}`, { GET: listStreams }],
	[`v2/ddl/${encodedDatabase}/streams/${stream}${params}`, { GET: listStreams }],
	[`v2/ddl/${database}/streams/?${params}`, { POST: createStream }],
	[`v2/ddl/${database}/streams/${stream}${params}`, streamHandlers],
	[`v1/ddl/externalstreams${params}`, { POST: createExternalStream }],
	[`v1/ddl/inputs${params}`, { GET: listInputs }],
	[`v1/ddl/inputs/${encodedDatabase}${params}`, { GET: listInputs }],
	[String.raw`v1/ddl/inputs/${encodedDatabase}/(?<input>[%\-.\w]+)${params}`, { GET: listInputs }],
	[`v1/ddl/rawstores${params}`, { GET: listRawStores, POST: createRawStore }],
	[`v1/ddl/rawstores/${stream}${params}`, { DELETE: dropStream }],
	[`v1/ddl/databases${params}`, { GET: listDatabases, POST: createDatabase }],
	[`v1/ddl/databases/${database}${params}`, { DELETE: dropDatabase }],
	["v1/sqlanalyzer", { POST: analyzeQuery }],
	["v1/sqlformat", { POST: formatQuery }],
	[String.raw`v1/udfs(?:/?|/(?<func>[%\w]+))`, { GET: getFunctions, POST: createFunction, DELETE: dropFunction }],
	["ping", { GET: ping }],
	["info", { GET: serverInfo }],
	["v1/clusterinfo", { GET: clusterInfo }],
	[`v1/storageinfo${place}`, { GET: storageInfo }],
	[`v1/dependencies${place}`, { GET: dependencies }],
	["v1/python_status", { GET: pythonStatus }],
	["v1/log_level", { GET: getLogLevels, POST: setLogLevel }],
	["apis", { GET: apiDescriptions }],
	[
		String.raw`v1/python_packages(?:/?${params}|/(?<name>[%\w.\-]+))`,
		{ GET: listPackages, POST: installPackages, DELETE: uninstallPackage },
	],
];

const routes = table.map(([path, handlers]) => ({ pattern: new RegExp(`^/(?:timeplusd|proton)/${path}$`), handlers }));

/** Finds who answers a request. The parts of the path are still as the client has written them. */
export function findRoute(
	method: string,
	uri: string,
): { handle: RestHandler; path: Readonly<Record<string, string | undefined>> } | undefined {
	for (const { pattern, handlers } of routes) {
		const handle = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
		const match = handle && pattern.exec(uri);
		if (match) return { handle, path: match.groups ?? {} };
	}
	return undefined;
}
