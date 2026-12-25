import { type Connection, ConnectionError } from "../../src/connectors/host.ts";

/** Two ends of a connection within this process. */
export function pipe(): [Connection, Connection] {
	const queues: (Uint8Array | undefined)[][] = [[], []];
	const wake: (() => void)[] = [() => {}, () => {}];
	const end = (own: 0 | 1): Connection => ({
		async write(bytes) {
			queues[1 - own]!.push(bytes.slice());
			wake[1 - own]!();
		},
		async read() {
			while (queues[own]!.length === 0) {
				await new Promise<void>((done) => {
					wake[own] = done;
				});
			}
			return queues[own]![0] && queues[own]!.shift();
		},
		close() {
			for (const side of [0, 1]) {
				queues[side]!.push(undefined);
				wake[side]!();
			}
		},
		startTls: () => Promise.reject(new ConnectionError("tls", "There is no TLS")),
	});
	return [end(0), end(1)];
}
