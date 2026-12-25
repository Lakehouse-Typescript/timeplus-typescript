import { type Address, type Connection, ConnectionError, type Host } from "../../src/connectors/host.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { pipe } from "./pipe.ts";

/** A machine where somebody listens on some ports. */
export abstract class FakeHost implements Host {
	readonly files = new MemoryFiles();
	readonly environment = {};
	readonly name = "test";
	readonly #ports: readonly number[];
	/** How many connections there were. */
	connections = 0;

	constructor(...ports: readonly number[]) {
		this.#ports = ports;
	}

	fetchWith(): typeof fetch {
		return () => Promise.reject(new Error("There is no HTTP"));
	}

	fullPath(path: string): string {
		return path;
	}

	async connect({ port }: Address): Promise<Connection> {
		if (!this.#ports.includes(port)) throw new ConnectionError("refused", "Nobody is there");
		this.connections++;
		const [client, server] = pipe();
		// It ends when the client has gone.
		this.serve(server, port).catch(() => server.close());
		return client;
	}

	protected abstract serve(connection: Connection, port: number): Promise<void>;
}

/** Rows for the text of a query, or an error. */
export type Answer = (query: string) => readonly (readonly (string | null)[])[] | Error;
