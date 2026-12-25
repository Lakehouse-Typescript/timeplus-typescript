import type { Socket } from "node:net";

/** How many clients of a port wait for others to go. */
const MOST_WAITING = 64;

interface Port {
	/** Clients that are being served. */
	count: number;
	readonly waiting: { readonly socket: Socket; readonly enter: () => void }[];
}

/**
 * Lets in no more clients than `max_connections` says, which all ports share. A client that comes later is sent away; only if its own
 * port has all the others does it wait until one of them has gone.
 */
export class Admission {
	readonly #most: number;
	readonly #ports = new Map<string, Port>();
	#count = 0;

	constructor(most: number) {
		this.#most = most;
	}

	/** Calls `enter` as soon as there is room for a client. */
	admit(name: string, socket: Socket, enter: () => void): void {
		let port = this.#ports.get(name);
		if (!port) this.#ports.set(name, (port = { count: 0, waiting: [] }));
		if (this.#count < this.#most) this.#serve(port, socket, enter);
		else if (port.count === this.#most && port.waiting.length < MOST_WAITING) port.waiting.push({ socket, enter });
		else socket.destroy();
	}

	#serve(port: Port, socket: Socket, enter: () => void): void {
		this.#count++;
		port.count++;
		socket.once("close", () => {
			this.#count--;
			port.count--;
			for (;;) {
				const next = port.waiting.shift();
				if (!next) return;
				if (next.socket.destroyed) continue;
				return this.#serve(port, next.socket, next.enter);
			}
		});
		enter();
	}
}
