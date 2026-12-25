import { AccessControl } from "../access/access-control.ts";
import { decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { type LogLevel, logLevels } from "../common/loggers.ts";
import { VERSION } from "../common/version.ts";
import { type EngineOptions, LocalEngine } from "../engine.ts";
import { type Files, MemoryFiles } from "../storage/files.ts";
import { mergesHere } from "../storage/mergetree/merge-runner.ts";
import { checkOptions } from "./arguments.ts";
import { Connection, type SettingValues, setAll } from "./connection.ts";
import { withPublicErrors } from "./errors.ts";
import type { ValueOptions } from "./from-columns.ts";
import { currentPlatform } from "./platform.ts";

export interface OpenOptions {
	/** The folder for the data, in Node.js. Without it everything is in memory and gone in the end. */
	readonly path?: string;
	/** Another place for the data. */
	readonly files?: Files;
	/** Settings that every connection starts with. */
	readonly settings?: SettingValues;
	/** What some types become in JavaScript. */
	readonly values?: ValueOptions;
	/** The time zone of `datetime` values in text that name none; `UTC` if left out. */
	readonly timeZone?: string;
	/** `false` if Node.js is not to start threads that merge what is on the disk. This thread does it then. */
	readonly workers?: boolean;
	/** Gets messages of the engine, such as that a materialized view starts again after an error. */
	readonly log?: (level: LogLevel, source: string, message: string) => void;
	/** The least important messages that `log` gets; `"information"` if left out. */
	readonly logLevel?: LogLevel;
}

export interface ConnectOptions {
	/** `default` if left out, who may do everything. */
	readonly user?: string;
	readonly password?: string;
	readonly database?: string;
	/** Settings on top of those of the user and of {@link OpenOptions.settings}. */
	readonly settings?: SettingValues;
	readonly values?: ValueOptions;
}

const openOptions: Readonly<Record<keyof OpenOptions, true>> = {
	path: true,
	files: true,
	settings: true,
	values: true,
	timeZone: true,
	workers: true,
	log: true,
	logLevel: true,
};
const connectOptions: Readonly<Record<keyof ConnectOptions, true>> = {
	user: true,
	password: true,
	database: true,
	settings: true,
	values: true,
};

/** A database in this process, and a connection to it. */
export class Timeplus extends Connection {
	readonly #access: AccessControl;
	readonly #values: ValueOptions;
	readonly #connections = new Set<Connection>();
	#closing: Promise<void> | undefined;

	/** Version of Proton that this one does the same as. */
	static readonly protonVersion = VERSION;

	private constructor(session: ConstructorParameters<typeof Connection>[0], access: AccessControl, values: ValueOptions) {
		super(session, values);
		this.#access = access;
		this.#values = values;
	}

	/**
	 * Opens the database of a folder, or a new one in memory, and starts its materialized views.
	 *
	 * @example
	 * const db = await Timeplus.open({ path: "./data" });
	 */
	static open(options: OpenOptions = {}): Promise<Timeplus> {
		return withPublicErrors(async () => {
			checkOptions("Timeplus.open()", options, Object.keys(openOptions));
			const { log, values = {}, logLevel = "information" } = options;
			if (!logLevels.includes(logLevel)) {
				throw new DbError("BAD_ARGUMENTS", encodeUtf8(`There is no logLevel ${logLevel}. There are: ${logLevels.join(", ")}`));
			}
			const given = currentPlatform().options(options.path);
			const files: Files = options.files ?? given.files ?? new MemoryFiles();
			let engine: LocalEngine | undefined;
			try {
				const timeZone = options.timeZone ?? "UTC";
				const access = new AccessControl({ files, timeZone });
				const engineOptions: EngineOptions = {
					...given,
					...(options.workers === false && { merges: mergesHere }),
					files,
					timeZone,
					access,
					logLevel,
					...(log && { log: (level: LogLevel, source: string, message: string) => log(level, decodeUtf8(source), decodeUtf8(message)) }),
				};
				engine = new LocalEngine(engineOptions);
				setAll(engine.settings, options.settings);
				await engine.start();
				return new Timeplus(await logIn(engine, access), access, values);
			} catch (error) {
				await (engine ? engine.stop() : files.close?.());
				throw error;
			}
		});
	}

	/** Another connection, with settings of its own and as another user if you like. */
	connect(options: ConnectOptions = {}): Promise<Connection> {
		return withPublicErrors(async () => {
			checkOptions("connect()", options, Object.keys(connectOptions));
			const { user, password, database, settings, values } = options;
			const session = await logIn(this.engine, this.#access, user, password);
			if (database !== undefined) {
				this.engine.catalog.getDatabase(encodeUtf8(database));
				session.currentDatabase = encodeUtf8(database);
			}
			setAll(session.settings, settings);
			const connection = new Connection(session, { ...this.#values, ...values });
			this.#connections.add(connection);
			return connection;
		});
	}

	/** Ends everything that runs and writes down what is only in memory. */
	override close(): Promise<void> {
		this.#closing ??= withPublicErrors(async () => {
			for (const connection of this.#connections) await connection.close();
			await super.close();
			await this.engine.stop();
		});
		return this.#closing;
	}
}

const logIn = (engine: LocalEngine, access: AccessControl, user = "default", password = "") =>
	access.logIn(
		engine,
		encodeUtf8(user),
		{ kind: "password", password: encodeUtf8(password) },
		{ interface: "embedded", address: "127.0.0.1" },
	);
