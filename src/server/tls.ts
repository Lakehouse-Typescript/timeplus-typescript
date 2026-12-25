import type { Socket } from "node:net";
import { createServer, type Server, type TLSSocket } from "node:tls";
import type { Configuration } from "./config/node.ts";
import { readTls } from "./config/tls.ts";

/** Tells two connections of clients apart. */
const nameOf = ({ remoteAddress, remotePort, localAddress, localPort }: Socket): string =>
	`${remoteAddress} ${remotePort} ${localAddress} ${localPort}`;

/** What clients get who do not encrypt. A client of the native protocol tells by it that it is at the wrong port. */
const notEncrypted = Uint8Array.of(0x15, 3, 3, 0, 2, 2, 22);

interface Waiting {
	readonly socket: Socket;
	readonly enter: (secure: TLSSocket) => void;
}

/** Encrypts connections of clients, as `openSSL.server` in the configuration says. */
export class TlsGate {
	readonly #server: Server;
	/** Those that have not agreed on a key yet. */
	readonly #waiting = new Map<string, Waiting>();

	/** `fail` hears why a client does not get in. */
	constructor(config: Configuration, fail: (socket: Socket, reason: string) => void) {
		const { context, verification, onBadCertificate } = readTls(config, "server");
		// It opens no port, but is given connections that are there already.
		this.#server = createServer({ ...context, requestCert: verification !== "none", rejectUnauthorized: false }, (socket) => {
			const enter = this.#waiting.get(nameOf(socket))?.enter;
			const hasCertificate = socket.getPeerX509Certificate() !== undefined;
			const isGood = socket.authorized || onBadCertificate === "accept" || (!hasCertificate && verification !== "strict");
			if (verification === "none" || isGood) enter?.(socket);
			else {
				fail(socket, hasCertificate ? "certificate verify failed" : "peer did not return a certificate");
				socket.destroy();
			}
		});
		this.#server.on("tlsClientError", (error: NodeJS.ErrnoException, socket) => {
			if (error.code === "ERR_SSL_WRONG_VERSION_NUMBER") this.#waiting.get(nameOf(socket))?.socket.write(notEncrypted);
			const [, number, , reason] = /error:(\w+):([^:]*):[^:]*:([^:]*)/.exec(error.message) ?? [];
			fail(socket, number ? `error:${number}:SSL routines::${reason}` : error.message);
			socket.destroy();
		});
	}

	/** Encrypts a connection and calls `enter` with it as soon as both sides have a key. */
	take(socket: Socket, enter: (secure: TLSSocket) => void): void {
		const name = nameOf(socket);
		this.#waiting.set(name, {
			socket,
			enter: (secure) => {
				this.#waiting.delete(name);
				secure.on("error", () => secure.destroy());
				enter(secure);
			},
		});
		socket.once("close", () => this.#waiting.delete(name));
		this.#server.emit("connection", socket);
	}
}
