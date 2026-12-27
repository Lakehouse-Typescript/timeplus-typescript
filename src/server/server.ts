import { existsSync } from "node:fs";
import { type AddressInfo, createServer, type Server as NetServer, type Socket } from "node:net";
import { hostname } from "node:os";
import type { Credentials } from "../access/passwords.ts";
import { encodeUtf8 } from "../common/bstr.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { EngineOptions, LocalEngine } from "../engine.ts";
import type { ClientInfo, Session } from "../interpreter/context.ts";
import { makeRoom } from "../processors/shared-memory.ts";
import { Collector } from "../storage/system/collector.ts";
import type { PythonRequirements } from "../udf/python/requirements.ts";
import { Admission } from "./admission.ts";
import { embeddedConfig } from "./config/embedded.ts";
import { LiveConfig } from "./config/live.ts";
import { loadConfig } from "./config/load.ts";
import { Configuration } from "./config/node.ts";
import { FileWatch, filesOf } from "./config/watch.ts";
import { parseXml } from "./config/xml.ts";
import type { PortMode, ServerCore } from "./core.ts";
import { openDatabase, readUsers, usersFile } from "./database.ts";
import { HeapWatch } from "./heap-watch.ts";
import { serveHttp } from "./http/connection.ts";
import type { HttpRoute } from "./http/exchange.ts";
import { addConfiguredHeaders, makeRoutes, metricsRoutes } from "./http/routes.ts";
import { NamedSessions } from "./http/sessions.ts";
import { type Logs, levelsIn } from "./logs.ts";
import { messageSources } from "./message-sources.ts";
import { PostgresConnection } from "./postgresql/connection.ts";
import { metricsHandler } from "./prometheus.ts";
import { pythonRequirements } from "./python-requirements.ts";
import { restHandler } from "./rest/handler.ts";
import { TcpConnection } from "./tcp/connection.ts";
import { TlsGate } from "./tls.ts";

const live: PortMode = { isSnapshot: false, isClickhouseCompatible: false };
const snapshot: PortMode = { isSnapshot: true, isClickhouseCompatible: false };
const compatible: PortMode = { isSnapshot: true, isClickhouseCompatible: true };

/** The keys of the configuration that have the port of a protocol. Some have an older and a newer name. */
const portKeys = {
	tcp: ["node.tcp.port", "tcp_port"],
	table_tcp: ["node.table_tcp.port", "table_tcp_port"],
	http: ["node.http.port", "http_port"],
	table_http: ["node.table_http.port", "table_http_port"],
	postgresql: ["node.postgresql.port", "postgresql_port"],
	prometheus: ["prometheus.port"],
} as const;

export type PortName = keyof typeof portKeys;
/** Those that can be told to speak TLS, and how the setting of the port is called then. */
const securePorts: Readonly<Partial<Record<PortName, string>>> = {
	tcp: "tcp_secure",
	table_tcp: "table_tcp_secure",
	http: "https",
	table_http: "table_https",
	postgresql: "postgresql",
};
/** The ports of a server by their protocols; `table_…` are those that read streams as tables. */
export type Ports = Readonly<Partial<Record<PortName, number>>>;

export interface ServerOptions {
	/** What is built in if it is left out. */
	readonly config?: Configuration;
	/** Where the configuration was read, to find the files that it names. */
	readonly configPath?: string;
	/** Gets all messages, if they do not go where the configuration wants them. */
	readonly log?: EngineOptions["log"];
	readonly logs?: Logs;
	/**
	 * A database that is open already, with its users. The server opens its ports for it and does nothing else: whoever has opened the
	 * database closes it too. Without it the server opens the one that the configuration names.
	 */
	readonly engine?: LocalEngine;
	/** The ports to open, in place of all those in the configuration. For 0 the system chooses a free one, see {@link Server.ports}. */
	readonly ports?: Ports;
	/** The addresses to listen on, in place of `listen_host` in the configuration. */
	readonly hosts?: readonly string[];
}

/** Reads the configuration of a server: the file, if there is one, or what is built in. */
export function readServerConfig(path: string | undefined, overrides: ReadonlyMap<string, string> = new Map()): Configuration {
	// Without a file the logs lie in the folder for the data, wherever that is.
	const folder = `${overrides.get("path") ?? "./proton-data"}/`.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
	const embedded = embeddedConfig.replaceAll("./proton-data/", () => folder);
	return new Configuration(loadConfig(path ?? "config.xml", path === undefined ? embedded : undefined), overrides);
}

function portsIn(config: Configuration): Ports {
	const ports: Partial<Record<PortName, number>> = {};
	for (const [name, keys] of Object.entries(portKeys) as [PortName, readonly string[]][]) {
		for (const key of keys) {
			const port = config.number(key);
			if (port > 65535)
				throw new DbError("INVALID_CONFIG_PARAMETER", `The port ${port} of ${key} in the configuration is larger than 65535`);
			if (port > 0) ports[name] ??= port;
		}
	}
	return ports;
}

const isSecure = (name: PortName, config: Configuration): boolean => name in securePorts && config.bool(`node.${name}.is_tls_port`);

/** Where `system.metrics` counts the clients of each port. */
const connectionMetrics: Readonly<Record<PortName, string>> = {
	tcp: "TCPConnection",
	table_tcp: "TCPConnection",
	http: "HTTPConnection",
	table_http: "HTTPConnection",
	postgresql: "PostgreSQLConnection",
	prometheus: "HTTPConnection",
};

/** A server with all of its ports. */
export class Server implements ServerCore {
	readonly engine: LocalEngine;
	readonly displayName: string;
	readonly config: Configuration;
	isStopping = false;
	readonly #configPath: string | undefined;
	readonly #live = new LiveConfig();
	readonly #watches: FileWatch[] = [];
	readonly #ownsEngine: boolean;
	readonly #collector: Collector;
	#requirements: PythonRequirements | undefined;
	#heapWatch: HeapWatch | undefined;
	#logs: Logs | undefined;
	/** Whether a port that cannot be opened is an error. Otherwise the server does with those that it gets, as long as there is one. */
	readonly #needsAllPorts: boolean;
	readonly #hosts: readonly string[];
	readonly #ports: Partial<Record<PortName, number>>;
	/** The sessions of our clients. Others can use the same database without us. */
	readonly #clients = new WeakSet<Session>();
	readonly #sessions = new NamedSessions();
	readonly #listeners: NetServer[] = [];
	readonly #sockets = new Set<Socket>();
	/** How many answers are given now. */
	#answers = 0;
	readonly #admission: Admission;
	/** Encrypts connections. Made when the first port needs it. */
	#gate: TlsGate | undefined;

	constructor({ config, configPath, log, logs, engine, ports, hosts }: ServerOptions) {
		this.config = config ?? new Configuration(parseXml(embeddedConfig, "embedded.xml"));
		this.displayName = encodeUtf8(this.config.string("display_name") || hostname());
		this.#ports = { ...(ports ?? portsIn(this.config)) };
		this.#needsAllPorts = ports !== undefined;
		const given = hosts ?? this.config.list("", "listen_host");
		this.#hosts = given.length > 0 ? given : ["::1", "0.0.0.0"];
		this.#ownsEngine = engine === undefined;
		this.#configPath = configPath;
		this.#admission = new Admission(this.config.number("max_connections", 1024));
		this.#live.read(this.config, configPath ?? "config.xml");
		this.engine =
			engine ??
			openDatabase({
				config: this.config,
				live: this.#live,
				configPath,
				displayName: this.displayName,
				ports: this.#namedPorts(),
				log: logs?.write ?? log,
				logLevel: levelsIn(this.config).all,
			});
		this.#collector = new Collector(this.engine);
		if (engine) return;
		this.#logs = logs;
		this.engine.loggers.outputs = logs;
		for (const source of messageSources) this.engine.loggers.isOn("trace", source);
		this.#setLogLevels();
		this.#logNotes();
	}

	#setLogLevels(): void {
		const { loggers } = this.engine;
		const { all, sources } = levelsIn(this.config);
		loggers.setAll(all);
		for (const [name, level] of sources) {
			loggers.isOn("trace", name);
			loggers.set(name, level);
		}
		// Levels of single sources do not count for the files.
		this.#logs?.setLevels(this.config);
	}

	/** Tells what has come of the configuration. */
	#logNotes(): void {
		for (const [level, text] of this.#live.notes) this.engine.log(level, "Application", text);
	}

	/** Reads the configuration again. What can change while the server runs takes effect; the rest does when it is started again. */
	reload(): void {
		const path = this.#configPath;
		if (path === undefined) return;
		const before = this.config.root;
		this.config.root = loadConfig(path);
		try {
			this.#live.read(this.config, path);
			this.#setLogLevels();
			this.#logNotes();
		} catch (error) {
			this.config.root = before;
			this.#live.read(this.config, path);
			throw error;
		}
	}

	/** Reads the users of the configuration again. */
	reloadUsers(): void {
		const path = usersFile(this.config, this.#configPath);
		this.engine.access?.reload(readUsers(this.config, path), path);
	}

	/** Reads files again when they change. A mistake in them is logged, and all stays as it is. */
	#watch(): void {
		const path = this.#configPath;
		if (path === undefined) return;
		const watch = (file: string, reload: () => void): void => {
			const changed = (): void => {
				this.engine.log("debug", "ConfigReloader", `Loading config '${file}'`);
				try {
					reload();
					this.engine.log("debug", "ConfigReloader", `Loaded config '${file}', performed update on configuration`);
				} catch (error) {
					this.engine.log("error", "ConfigReloader", `Error loading config from '${file}': ${toDbError(error).display()}`);
				}
			};
			this.#watches.push(new FileWatch(() => filesOf(file, this.config.root), changed));
		};
		watch(path, () => this.reload());
		watch(usersFile(this.config, path), () => this.reloadUsers());
	}

	/** The ports by the names of their settings. */
	#namedPorts(): ReadonlyMap<string, number> {
		const ports = Object.entries(this.#ports) as [PortName, number][];
		return new Map(ports.map(([name, port]) => [`${(isSecure(name, this.config) && securePorts[name]) || name}.port`, port]));
	}

	/** The ports that are open. */
	get ports(): Ports {
		return this.#ports;
	}

	option(key: string): string | undefined {
		return this.config.get(key);
	}

	addOriginHeaders(set: (name: string, value: string) => void): boolean {
		return addConfiguredHeaders(set, this.config);
	}

	async logIn(name: string, credentials: Credentials, client: ClientInfo): Promise<Session> {
		const { access } = this.engine;
		if (!access) throw new DbError("AUTHENTICATION_FAILED", "The database has no users");
		const session = await access.logIn(this.engine, name, credentials, client);
		this.#clients.add(session);
		return session;
	}

	/** Gets the packages that the configuration wants for functions in Python. The server also starts without them. */
	#followRequirements(): void {
		try {
			this.#requirements = pythonRequirements(this.config, this.engine);
			this.#requirements?.start();
		} catch (error) {
			this.engine.log("error", "Application", `Failed to start Python requirements reconciler: ${toDbError(error).display()}`);
		}
	}

	/** How many milliseconds are between two rounds of collecting rows for a log, if the configuration has the log. */
	#pauseOf(log: string): number | undefined {
		return this.config.has(log) ? this.config.number(`${log}.collect_interval_milliseconds`, 1000) : undefined;
	}

	/** Loads the data and opens the ports. */
	async start(): Promise<void> {
		if (this.#ownsEngine) {
			this.#heapWatch = new HeapWatch((used, limit) => makeRoom(this.engine, used, limit));
			if (this.engine.memoryLimits) this.engine.memoryLimits.checkHeap = () => this.#heapWatch?.check();
			this.#followRequirements();
			await this.engine.start();
			this.#watch();
			this.#collector.start({ states: this.#pauseOf("introspection_state_log"), traffic: this.#pauseOf("stream_metric_log") });
		}
		const tcp = (mode: PortMode) => (socket: Socket) => void new TcpConnection(this, socket, mode).run();
		await this.#listen("tcp", ["native protocol (tcp): ", "native protocol (tcp_secure): "], tcp(live));
		await this.#listen("table_tcp", ["snapshot server (tcp): ", "snapshot server (tcp_secure): "], tcp(snapshot));
		await this.#listen("http", ["http://", "https://"], this.#http(live));
		await this.#listen("table_http", ["http://", "https://"], this.#http(compatible));
		let postgresClients = 0;
		// These clients ask for encryption, whatever the configuration says of the port.
		const gate = this.#ports.postgresql !== undefined && this.#hasCertificate() ? this.#openGate() : undefined;
		await this.#listen("postgresql", ["PostgreSQL compatibility protocol: "], (socket) => {
			void new PostgresConnection(this, socket, postgresClients++, gate).run();
		});
		const metrics = metricsRoutes(this.config, this.#metrics);
		await this.#listen("prometheus", ["Prometheus: http://"], (socket) => void serveHttp(this, socket, metrics, this.#sessions));
		if (this.#listeners.length === 0 && !this.#needsAllPorts) {
			const hint = "(add valid listen_host and 'tcp_port' or 'http_port' to configuration file.)";
			throw new DbError("NO_ELEMENTS_IN_CONFIG", `No servers started ${hint}`);
		}
	}

	readonly #metrics = (path: string) => metricsHandler(this, this.config, path);

	#http(mode: PortMode): (socket: Socket) => void {
		const routes: HttpRoute[] = makeRoutes({
			config: this.config,
			mode,
			userFiles: this.engine.userFiles.folder,
			more: [{ matches: ({ path }) => /^\/(proton|timeplusd)/.test(path), handle: restHandler(mode) }],
			metrics: this.#metrics,
		});
		return (socket) => void serveHttp(this, socket, routes, this.#sessions);
	}

	#hasCertificate(): boolean {
		const files = ["certificateFile", "privateKeyFile"].map((key) => this.config.string(`openSSL.server.${key}`));
		return files.every((file) => file !== "" && existsSync(file));
	}

	#openGate(): TlsGate {
		this.#gate ??= new TlsGate(this.config, ({ remoteAddress, remotePort }, reason) => {
			const place = `while reading from socket (${remoteAddress}:${remotePort})`;
			this.engine.log("error", "ServerErrorHandler", `Code: 210. DB::NetException: SSL Exception: ${reason}, ${place}. (NETWORK_ERROR)`);
		});
		return this.#gate;
	}

	/** Opens a port. `protocols` is what the log calls it, without and with encryption. */
	async #listen(name: PortName, protocols: readonly [string, string?], accept: (socket: Socket) => void): Promise<void> {
		let port = this.#ports[name];
		if (port === undefined) return;
		delete this.#ports[name];
		const isTls = protocols[1] !== undefined && isSecure(name, this.config);
		let gate: TlsGate | undefined;
		try {
			if (isTls) gate = this.#openGate();
		} catch (error) {
			for (const host of this.#hosts) this.#refuse(name, host, port, toDbError(error));
			return;
		}
		const protocol = protocols[isTls ? 1 : 0];
		for (const host of this.#hosts) {
			const listener = createServer({ noDelay: true, keepAlive: true, allowHalfOpen: true }, (socket) => {
				this.#sockets.add(socket);
				this.#countConnection(connectionMetrics[name], 1);
				socket.on("error", () => socket.destroy());
				socket.on("close", () => {
					this.#sockets.delete(socket);
					this.#countConnection(connectionMetrics[name], -1);
				});
				this.#admission.admit(name, socket, () => {
					if (gate) gate.take(socket, accept);
					else accept(socket);
				});
			});
			try {
				await new Promise<void>((done, failed) => {
					listener.once("error", failed);
					listener.listen({ port, host }, done);
				});
			} catch (error) {
				this.#refuse(name, host, port, error as NodeJS.ErrnoException);
				continue;
			}
			this.#listeners.push(listener);
			port = (listener.address() as AddressInfo).port;
			this.#ports[name] = port;
			this.engine.log("information", "Application", `Listening for ${protocol}${host.includes(":") ? `[${host}]` : host}:${port}`);
		}
	}

	#countConnection(metric: string, change: number): void {
		const { connections } = this.engine;
		connections.set(metric, (connections.get(metric) ?? 0) + change);
	}

	/** Deals with a port that cannot be opened. */
	#refuse(
		name: PortName,
		host: string,
		port: number,
		{ code, message }: Pick<NodeJS.ErrnoException, "message"> & { code?: string | number },
	): void {
		// A machine without IPv6 is no reason to give up.
		if (host === "::1" && (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT")) return;
		const reason = code === "EADDRINUSE" ? "Address already in use" : code === "EACCES" ? "Permission denied" : message;
		const [key] = portKeys[name];
		const other = port > 55_535 ? port - 10_000 : port + 10_000;
		const advice = this.#needsAllPorts
			? "With 0 the system chooses a free port"
			: `Choose another port with ${key} in the configuration, or on the command line with -- --${key}=${other}`;
		const text = `Listen [${host}]:${port} failed: ${reason}${code === "EADDRINUSE" || code === "EACCES" ? `. ${advice}` : ""}`;
		if (this.#needsAllPorts) throw new DbError("NETWORK_ERROR", text);
		this.engine.log("warning", "Application", text);
	}

	async answering<T>(answer: Promise<T>): Promise<T> {
		this.#answers++;
		try {
			return await answer;
		} finally {
			this.#answers--;
		}
	}

	/** Gives the answers some time that clients wait for, except those that never end. */
	async #finishAnswers(): Promise<void> {
		const { queries } = this.engine;
		const end = Date.now() + this.config.number("shutdown_wait_unfinished", 5) * 1000;
		const log = (text: string): void => this.engine.log("information", "Application", text);
		const endless = (): number => [...queries.values()].filter((query) => query.isEndless && this.#clients.has(query.session)).length;
		const left = (): number => this.#answers - endless();
		if (left() <= 0) return log("Closed all listening sockets.");
		log(`Closed all listening sockets. Waiting for ${left()} outstanding connections.`);
		// The last bytes of an answer may still be on their way when it is ready.
		const isBusy = (): boolean => left() > 0 || [...this.#sockets].some(({ writableLength }) => writableLength > 0);
		do await new Promise((resolve) => setTimeout(resolve, 20));
		while (isBusy() && Date.now() < end);
		if (left() <= 0) return log("Closed connections.");
		const advice = "To increase wait time add to config: <shutdown_wait_unfinished>60</shutdown_wait_unfinished>";
		log(`Closed connections. But ${left()} remain. Tip: ${advice}`);
	}

	/** Ends the queries of clients and closes the ports; then also the database, if it is not somebody else's. */
	async stop(): Promise<void> {
		this.isStopping = true;
		for (const watch of this.#watches) watch.stop();
		for (const listener of this.#listeners) listener.close();
		// As in Proton this setting does the opposite of what it says.
		if (!this.config.bool("shutdown_wait_unfinished_queries")) await this.#finishAnswers();
		// Queries that go on after a restart save where they are. Views would write their last rows again otherwise.
		if (this.#ownsEngine) await this.engine.checkpoints.stop();
		for (const { abort, session } of this.engine.queries.values()) {
			if (this.#ownsEngine || this.#clients.has(session)) abort.abort(new DbError("ABORTED", "Server shutdown is called"));
		}
		for (const socket of this.#sockets) socket.destroy();
		this.#sessions.clear();
		this.#collector.stop();
		if (this.#heapWatch && this.engine.memoryLimits) delete this.engine.memoryLimits.checkHeap;
		this.#heapWatch?.stop();
		await this.#requirements?.stop();
		if (this.#ownsEngine) await this.engine.stop();
	}
}
