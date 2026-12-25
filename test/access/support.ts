import { AccessControl } from "../../src/access/access-control.ts";
import { Block } from "../../src/common/block.ts";
import { encodeUtf8 } from "../../src/common/bstr.ts";
import { DbError } from "../../src/common/errors.ts";
import { type EngineOptions, LocalEngine } from "../../src/engine.ts";
import { createOutput, formatSettingsFrom } from "../../src/formats/index.ts";
import { QueryContext, type Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { embeddedConfig } from "../../src/server/config/embedded.ts";
import { loadConfig } from "../../src/server/config/load.ts";
import { Configuration } from "../../src/server/config/node.ts";
import { type Files, MemoryFiles } from "../../src/storage/files.ts";

const config = new Configuration(loadConfig("config.xml", embeddedConfig));

async function answer(session: Session, sql: string): Promise<string> {
	const context = new QueryContext(session, { settings: session.settings.clone() });
	const { header, rows, format = "TabSeparated" } = await executeQuery(encodeUtf8(sql), context);
	if (!rows) return "";
	const output = createOutput(format, header, formatSettingsFrom(context.settings));
	for await (const chunk of rows) {
		const columns = header.map(({ name, type }, i) => ({ name, type, column: chunk.columns[i]! }));
		output.write(new Block(columns, chunk.rows));
	}
	output.finish();
	return new TextDecoder().decode(output.take());
}

/** A server with the users of Proton's own configuration, to which clients send statements. */
export class Server {
	readonly #engine: LocalEngine;
	readonly #sessions = new Map<string, Session>();

	constructor(files: Files = new MemoryFiles(), options: EngineOptions = {}) {
		this.#engine = new LocalEngine({ ...options, access: new AccessControl({ config, files }) });
	}

	/** Loads the tables of an earlier server with the same files. */
	start(): Promise<void> {
		return this.#engine.start();
	}

	stop(): Promise<void> {
		return this.#engine.stop();
	}

	/**
	 * Runs statements one after the other and gives the rows of the last one, or its error. `user` can have a password and the name of a
	 * session that lasts: `somebody:password@session`.
	 */
	async as(user: string, ...statements: readonly string[]): Promise<string> {
		let result = "";
		for (const sql of statements) {
			try {
				result = await answer(await this.#session(user), sql);
			} catch (error) {
				if (!(error instanceof DbError)) throw error;
				result = error.display();
			}
		}
		return result.trimEnd();
	}

	async #session(user: string): Promise<Session> {
		const known = this.#sessions.get(user);
		if (known) return known;
		const [, name, password = "", lasting] = /^([^:@]*)(?::([^@]*))?(?:@(.*))?$/.exec(user) as unknown as [
			string,
			string,
			string?,
			string?,
		];
		const credentials = { kind: "password", password: name === "proton" ? "proton@t+" : password } as const;
		const client = { interface: "http", httpMethod: "post", address: "127.0.0.1" } as const;
		const session = await this.#engine.access!.logIn(this.#engine, name, credentials, client);
		session.isPassing = lasting === undefined;
		if (lasting) this.#sessions.set(user, session);
		return session;
	}

	/** Like {@link as}, for statements of the user who may do everything. All have to work. */
	async prepare(...statements: readonly string[]): Promise<void> {
		for (const sql of statements) {
			const result = await this.as("proton", sql);
			if (result.startsWith("Code:")) throw new Error(`${sql}: ${result}`);
		}
	}
}

/** Runs the statements of a transcript again, and gives it with the answers of now. */
export async function replay(server: Server, lines: readonly string[]): Promise<string> {
	const result: string[] = [];
	for (const line of lines) {
		if (line.startsWith("\t")) continue;
		result.push(line);
		const [, user, sql] = /^(\S+)> (.*)$/.exec(line) ?? [];
		if (!user || !sql) continue;
		const answer = (await server.as(user, sql)).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<uuid>");
		if (answer !== "") result.push(...answer.split("\n").map((text) => `\t${text}`.trimEnd()));
	}
	return result.join("\n");
}
