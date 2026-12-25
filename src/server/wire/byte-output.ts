import type { Socket } from "node:net";

/** Sends bytes, as fast as the other side takes them. */
export class ByteOutput {
	readonly #socket: Socket;
	#drained: Promise<void> | undefined;

	constructor(socket: Socket) {
		this.#socket = socket;
	}

	/** False if nobody listens any more. */
	get isOpen(): boolean {
		return this.#socket.writable;
	}

	/** True while the other side is slower than we are. */
	get isBusy(): boolean {
		return this.#socket.writableNeedDrain;
	}

	/** Sends several pieces at once. */
	sendAll(pieces: readonly Uint8Array[]): Promise<void> | undefined {
		if (pieces.length === 1) return this.send(pieces[0]!);
		this.#socket.cork();
		let busy: Promise<void> | undefined;
		for (const piece of pieces) busy = this.send(piece) ?? busy;
		this.#socket.uncork();
		return this.isBusy ? busy : undefined;
	}

	/** Sends bytes that will not be changed any more. The promise is kept when there is room for more. */
	send(bytes: Uint8Array): Promise<void> | undefined {
		if (!this.isOpen || this.#socket.write(bytes)) return undefined;
		this.#drained ??= new Promise((resolve) => {
			const done = () => {
				this.#drained = undefined;
				this.#socket.off("drain", done);
				this.#socket.off("close", done);
				resolve();
			};
			this.#socket.on("drain", done);
			this.#socket.on("close", done);
		});
		return this.#drained;
	}

	/** Says that nothing more will come. */
	end(): void {
		this.#socket.end();
	}
}
