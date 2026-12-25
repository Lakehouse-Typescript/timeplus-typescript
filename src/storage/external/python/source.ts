import type { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { sleep } from "../../../connectors/timing.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import { StreamingSource } from "../../../processors/streaming-source.ts";
import type { TableProgram } from "../../../udf/python/table-program.ts";

/** Milliseconds after which a query that waits for rows gets a sign of life. */
const PATIENCE = 200;

/** Gives the rows that an iterator in Python makes. It cannot go back, so checkpoints have nothing to say about it. */
export class PythonSource extends StreamingSource {
	readonly name = "PythonStreamingSource";
	readonly #program: TableProgram;
	readonly #isEndless: boolean;
	#asked: Promise<Chunk | undefined> | undefined;
	#position = -1;

	constructor(program: TableProgram, isEndless: boolean) {
		super(program.header);
		this.#program = program;
		this.#isEndless = isEndless;
	}

	override get position(): number {
		return this.#position;
	}

	protected override async read(): Promise<Chunk | undefined> {
		this.#asked ??= this.#program.next();
		if (this.#isEndless) {
			const chunk = await Promise.race([this.#asked, sleep(PATIENCE).then(() => "nothing" as const)]);
			if (chunk === "nothing") return this.silence();
		}
		const chunk = await this.#asked;
		this.#asked = undefined;
		this.#position++;
		return chunk;
	}

	protected override save(_output: ByteWriter): void {}

	protected override load(_input: ByteReader): void {}

	override close(): void {
		this.#program.close();
		super.close();
	}
}
