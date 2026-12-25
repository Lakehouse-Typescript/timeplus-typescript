import type { LocalEngine } from "../../src/engine.ts";
import { type Files, MemoryFiles } from "../../src/storage/files.ts";
import type { StreamTable } from "../../src/storage/stream/table.ts";
import { TestClient } from "../system/support.ts";

/** An engine with streams that can end and start again on the same files. */
export class StreamClient {
	readonly files: Files;
	#client: TestClient;

	private constructor(files: Files) {
		this.files = files;
		this.#client = new TestClient({ files });
	}

	static async start(files: Files = new MemoryFiles()): Promise<StreamClient> {
		const client = new StreamClient(files);
		await client.engine.start();
		return client;
	}

	get engine(): LocalEngine {
		return this.#client.engine;
	}

	/** Runs statements one after the other and gives the rows of the last one. */
	run(...statements: readonly string[]): Promise<string> {
		return this.#client.run(...statements);
	}

	stream(name: string): StreamTable {
		return this.engine.catalog.get({ database: "default", name }) as StreamTable;
	}

	/** Runs statements, and moves the rows of a stream to its parts after each of them. */
	async fill(name: string, ...statements: readonly string[]): Promise<void> {
		for (const statement of statements) {
			const error = await this.run(statement);
			if (error) throw new Error(error);
			await this.stream(name).flush();
		}
	}

	/** Ends the engine and starts another one on the same files. `change` can do something to them in between. */
	async restart(change?: (files: Files) => void): Promise<void> {
		await this.engine.stop();
		change?.(this.files);
		this.#client = new TestClient({ files: this.files });
		await this.engine.start();
	}
}
