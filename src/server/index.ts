import { tmpdir } from "node:os";
import type { Timeplus } from "../node.ts";
import { embeddedConfig } from "./config/embedded.ts";
import { Configuration } from "./config/node.ts";
import { parseXml } from "./config/xml.ts";
import { type PortName, type Ports, Server } from "./server.ts";

/** Lets clients of Proton use a database that a program has open. */

export interface ServeOptions {
	/** The address to listen on; `127.0.0.1` if left out, which only this machine can reach. */
	readonly host?: string;
	/** Ports by protocol; those of Proton for `tcp`, `http`, `tableTcp` and `tableHttp` if left out. For 0 the system chooses a free one. */
	readonly ports?: ServerPorts;
}

export interface ServerPorts {
	/** For `proton client` and the native drivers. Streams are streams, as on port 8463 of Proton. */
	readonly tcp?: number;
	/** SQL and the ingestion of rows over HTTP, as on port 3218 of Proton. */
	readonly http?: number;
	/** Like {@link tcp}, but queries read what is there and end, as on port 7587 of Proton. */
	readonly tableTcp?: number;
	/** Like {@link http}, but queries read what is there and end, as on port 8123 of Proton. */
	readonly tableHttp?: number;
	/** For `psql` and other clients of PostgreSQL. */
	readonly postgresql?: number;
	/** Numbers about the engine for Prometheus, at `/metrics`. */
	readonly prometheus?: number;
}

const portNames: Readonly<Record<keyof ServerPorts, PortName>> = {
	tcp: "tcp",
	http: "http",
	tableTcp: "table_tcp",
	tableHttp: "table_http",
	postgresql: "postgresql",
	prometheus: "prometheus",
};

const usualPorts: ServerPorts = { tcp: 8463, http: 3218, tableTcp: 7587, tableHttp: 8123 };

/** Open ports of a database. */
export class RunningServer implements AsyncDisposable {
	/** The ports that are open. */
	readonly ports: ServerPorts;
	readonly #server: Server;

	/** @internal */
	constructor(server: Server) {
		this.#server = server;
		const open = Object.entries(portNames).filter(([, name]) => server.ports[name] !== undefined);
		this.ports = Object.fromEntries(open.map(([name, own]) => [name, server.ports[own]]));
	}

	/** Ends the queries of the clients and closes the ports. The database stays open. */
	async close(): Promise<void> {
		await this.#server.stop();
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}

/** Opens ports for a database. Its users can log in; at first there is only `default`, who has no password and may do everything. */
export async function serve(database: Timeplus, { host = "127.0.0.1", ports = usualPorts }: ServeOptions = {}): Promise<RunningServer> {
	const wanted = Object.entries(ports).filter(([, port]) => port !== undefined);
	const own: Ports = Object.fromEntries(wanted.map(([name, port]) => [portNames[name as keyof ServerPorts], port]));
	const config = new Configuration(parseXml(embeddedConfig, "embedded.xml"), new Map([["tmp_path", tmpdir()]]));
	const server = new Server({ config, engine: database.engine, ports: own, hosts: [host] });
	try {
		await server.start();
	} catch (error) {
		await server.stop();
		throw error;
	}
	return new RunningServer(server);
}
