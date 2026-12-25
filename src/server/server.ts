import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { AccessControl } from "../access/access-control.ts";
import type { Credentials } from "../access/passwords.ts";
import { NativeRemotes } from "../client/remotes.ts";
import { encodeUtf8 } from "../common/bstr.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { type LogLevel, logLevels } from "../common/loggers.ts";
import { settingInfo } from "../common/settings.ts";
import { randomUuid } from "../common/uuid.ts";
import { NodeHost } from "../connectors/node-host.ts";
import { type EngineOptions, LocalEngine } from "../engine.ts";
import type { ServerFacts } from "../functions/misc/server.ts";
import type { ClientInfo, Session } from "../interpreter/context.ts";
import { DiskFiles } from "../storage/disk-files.ts";
import { NodeScripts } from "../storage/node-scripts.ts";
import { setServerTimeZone } from "../types/index.ts";
import { embeddedConfig } from "./config/embedded.ts";
import { loadConfig } from "./config/load.ts";
import { Configuration } from "./config/node.ts";
import type { PortMode, ServerCore } from "./core.ts";
import { serveHttp } from "./http/connection.ts";
import type { HttpRoute } from "./http/exchange.ts";
import { addConfiguredHeaders, makeRoutes } from "./http/routes.ts";
import { NamedSessions } from "./http/sessions.ts";
import { messageSources } from "./message-sources.ts";
import { nodeNetwork } from "./network.ts";
import { restHandler } from "./rest/handler.ts";
import { TcpConnection } from "./tcp/connection.ts";

const live: PortMode = { isSnapshot: false, isClickhouseCompatible: false };
const snapshot: PortMode = { isSnapshot: true, isClickhouseCompatible: false };
const compatible: PortMode = { isSnapshot: true, isClickhouseCompatible: true };

export interface ServerOptions {
	readonly config: Configuration;
	/** Where the configuration was read, to find the files that it names. */
	readonly configPath?: string;
	readonly log?: EngineOptions["log"];
}

/** Reads the configuration of a server: the file, if there is one, or what is built in. */
export function readServerConfig(path: string | undefined, overrides: ReadonlyMap<string, string> = new Map()): Configuration {
	return new Configuration(loadConfig(path ?? "config.xml", path === undefined ? embeddedConfig : undefined), overrides);
}

/** Ports have older and newer names in the configuration. */
function portOf(config: Configuration, ...names: readonly string[]): number | undefined {
	for (const name of names) {
		const port = config.number(name);
		if (port > 0) return port;
	}
	return undefined;
}

/** The uuid that a server gave itself when it first started. */
function serverUuid(folder: string): string {
	const file = join(folder, "uuid");
	if (existsSync(file)) return readFileSync(file, "utf8").trim();
	const uuid = randomUuid();
	writeFileSync(file, uuid);
	return uuid;
}

/** A server with all of its ports. */
export class Server implements ServerCore {
	readonly engine: LocalEngine;
	readonly displayName: string;
	readonly config: Configuration;
	readonly access: AccessControl;
	isStopping = false;
	readonly #userFiles: string;
	readonly #sessions = new NamedSessions();
	readonly #listeners: NetServer[] = [];
	readonly #sockets = new Set<Socket>();

	constructor({ config, configPath, log }: ServerOptions) {
		this.config = config;
		const beside = (path: string): string => (isAbsolute(path) || !configPath ? path : join(dirname(configPath), path));
		const data = resolve(config.string("path", "./proton-data/"));
		mkdirSync(data, { recursive: true });
		this.displayName = encodeUtf8(config.string("display_name") || hostname());
		const usersFile = config.get("user_directories.users_xml.path") ?? config.get("users_config");
		const usersPath = usersFile ? beside(usersFile) : (configPath ?? "");
		const userFiles = resolve(config.string("user_files_path", join(data, "user_files")));
		mkdirSync(userFiles, { recursive: true });
		this.#userFiles = userFiles;
		const timeZone = config.string("timezone") || "Etc/UTC";
		setServerTimeZone(timeZone);
		const files = new DiskFiles(data);
		this.access = new AccessControl({
			files,
			config,
			...(usersFile && existsSync(usersPath) && { users: new Configuration(loadConfig(usersPath)) }),
			usersPath,
			network: nodeNetwork,
			timeZone,
		});
		this.engine = new LocalEngine({
			files,
			userFiles: { files: new DiskFiles("/"), root: "", folder: userFiles },
			web: { fetch, streamsBodies: true },
			remotes: new NativeRemotes(),
			host: new NodeHost(),
			scripts: new NodeScripts(resolve(config.string("user_scripts_path", join(data, "user_scripts")))),
			settings: this.#globalSettings(),
			timeZone,
			facts: this.#facts(data),
			access: this.access,
			logLevel: this.#logLevel(),
			...(log && { log }),
		});
	}

	#logLevel(): LogLevel {
		const level = this.config.string("logger.level", "information").toLowerCase();
		const known = logLevels.find((name) => name === level);
		if (known) return known;
		throw new DbError("INVALID_CONFIG_PARAMETER", `Not a valid log level: ${level}`);
	}

	#globalSettings(): Record<string, string> {
		const settings: Record<string, string> = {};
		for (const name of this.config.keys("settings.global")) {
			if (settingInfo(name)) settings[name] = encodeUtf8(this.config.string(`settings.global.${name}`));
		}
		return settings;
	}

	#facts(data: string): ServerFacts {
		const { config } = this;
		const ports = new Map<string, number>();
		for (const [name, port] of Object.entries(this.#ports())) if (port !== undefined) ports.set(`${name}.port`, port);
		return {
			hostName: encodeUtf8(hostname()),
			displayName: this.displayName,
			uuid: serverUuid(data),
			ports,
			...(ports.has("tcp.port") && { tcpPort: ports.get("tcp.port")! }),
			macros: new Map(config.keys("macros").map((name) => [encodeUtf8(name), encodeUtf8(config.string(`macros.${name}`))])),
		};
	}

	#ports() {
		const { config } = this;
		return {
			tcp: portOf(config, "node.tcp.port", "tcp_port"),
			table_tcp: portOf(config, "node.table_tcp.port", "table_tcp_port"),
			http: portOf(config, "node.http.port", "http_port"),
			table_http: portOf(config, "node.table_http.port", "table_http_port"),
			postgresql: portOf(config, "node.postgresql.port", "postgresql_port"),
			prometheus: portOf(config, "prometheus.port"),
		};
	}

	option(key: string): string | undefined {
		return this.config.get(key);
	}

	addOriginHeaders(set: (name: string, value: string) => void): boolean {
		return addConfiguredHeaders(set, this.config);
	}

	logIn(name: string, credentials: Credentials, client: ClientInfo): Promise<Session> {
		return this.access.logIn(this.engine, name, credentials, client);
	}

	/** Loads the data and opens the ports. */
	async start(): Promise<void> {
		for (const source of messageSources) this.engine.loggers.isOn("trace", source);
		await this.engine.start();
		const ports = this.#ports();
		const tcp = (mode: PortMode) => (socket: Socket) => void new TcpConnection(this, socket, mode).run();
		await this.#listen(ports.tcp, "native protocol (tcp)", tcp(live));
		await this.#listen(ports.table_tcp, "snapshot server (tcp)", tcp(snapshot));
		await this.#listen(ports.http, "http", this.#http(live));
		await this.#listen(ports.table_http, "snapshot server (http)", this.#http(compatible));
	}

	#http(mode: PortMode): (socket: Socket) => void {
		const routes: HttpRoute[] = makeRoutes({
			config: this.config,
			mode,
			userFiles: this.#userFiles,
			more: [{ matches: ({ path }) => /^\/(proton|timeplusd)/.test(path), handle: restHandler(mode) }],
			metrics: ({ response }) => response.refuse(501),
		});
		return (socket) => void serveHttp(this, socket, routes, this.#sessions);
	}

	async #listen(port: number | undefined, name: string, accept: (socket: Socket) => void): Promise<void> {
		if (port === undefined) return;
		const hosts = this.config.list("", "listen_host");
		for (const host of hosts.length > 0 ? hosts : ["::1", "0.0.0.0"]) {
			const listener = createServer({ noDelay: true, keepAlive: true, allowHalfOpen: true }, (socket) => {
				this.#sockets.add(socket);
				socket.on("error", () => socket.destroy());
				socket.on("close", () => this.#sockets.delete(socket));
				accept(socket);
			});
			try {
				await new Promise<void>((done, failed) => {
					listener.once("error", failed);
					listener.listen({ port, host }, done);
				});
				this.#listeners.push(listener);
				this.engine.log("information", "Application", `Listening for ${name}: ${host.includes(":") ? `[${host}]` : host}:${port}`);
			} catch (error) {
				const { message } = toDbError(error);
				// A machine without IPv6 is no reason to give up.
				if (host === "::1") continue;
				throw new DbError("NETWORK_ERROR", `Listen [${host}]:${port} failed: ${message}`);
			}
		}
	}

	/** Ends the queries, closes the ports and writes down what is only in memory. */
	async stop(): Promise<void> {
		this.isStopping = true;
		for (const listener of this.#listeners) listener.close();
		for (const { abort } of this.engine.queries.values()) abort.abort(new DbError("ABORTED", "Server shutdown is called"));
		for (const socket of this.#sockets) socket.destroy();
		this.#sessions.clear();
		await this.engine.stop();
	}
}
