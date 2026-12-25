import type { ByteFlow } from "../../server/wire/byte-input.ts";
import type { Connection } from "../host.ts";

/** Gives the bytes of a connection to whoever listens. */
export class ConnectionFlow implements ByteFlow {
	#give: (chunk: Uint8Array) => void = () => {};
	readonly #enders: (() => void)[] = [];
	#isPaused = false;
	#goOn: (() => void) | undefined;

	constructor(connection: Connection) {
		void this.#pump(connection);
	}

	async #pump(connection: Connection): Promise<void> {
		try {
			for (let chunk = await connection.read(); chunk; chunk = await connection.read()) {
				this.#give(chunk);
				if (this.#isPaused) {
					await new Promise<void>((done) => {
						this.#goOn = done;
					});
				}
			}
		} catch {
			// Whoever waits for more bytes finds out that there are none.
		}
		for (const end of this.#enders) end();
	}

	on(event: "data" | "end" | "close" | "error", listener: (chunk: Uint8Array) => void): void {
		if (event === "data") this.#give = listener;
		else if (event === "end") this.#enders.push(listener as () => void);
	}

	pause(): void {
		this.#isPaused = true;
	}

	resume(): void {
		this.#isPaused = false;
		this.#goOn?.();
		this.#goOn = undefined;
	}
}
