import { mkdtempSync, rmSync } from "node:fs";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readServerConfig, Server } from "../../src/server/server.ts";

const portNames = [
	"node.tcp.port",
	"node.table_tcp.port",
	"node.http.port",
	"node.table_http.port",
	"node.postgresql.port",
	"prometheus.port",
];

async function freePorts(count: number): Promise<number[]> {
	const listeners = await Promise.all(
		Array.from({ length: count }, async () => {
			const listener = createServer();
			await new Promise<void>((done) => listener.listen(0, "0.0.0.0", done));
			return listener;
		}),
	);
	const ports = listeners.map((listener) => (listener.address() as AddressInfo).port);
	await Promise.all(listeners.map((listener) => new Promise((done) => listener.close(done))));
	return ports;
}

export interface TestServer {
	readonly server: Server;
	readonly tcp: number;
	readonly tableTcp: number;
	readonly http: number;
	readonly tableHttp: number;
	readonly postgresql: number;
	readonly prometheus: number;
	stop(): Promise<void>;
}

/** Starts a server with an empty data folder on ports that nobody else has. */
export async function startServer(options: Readonly<Record<string, string>> = {}): Promise<TestServer> {
	const folder = mkdtempSync(join(tmpdir(), "timeplus-server-"));
	const ports = await freePorts(portNames.length);
	const overrides = new Map([["path", folder], ["listen_host", "0.0.0.0"], ...Object.entries(options)] as [string, string][]);
	for (const [i, name] of portNames.entries()) overrides.set(name, String(ports[i]));
	const server = new Server({ config: readServerConfig(undefined, overrides) });
	await server.start();
	const [tcp, tableTcp, http, tableHttp, postgresql, prometheus] = ports as [number, number, number, number, number, number];
	const stop = async (): Promise<void> => {
		await server.stop();
		rmSync(folder, { recursive: true, force: true });
	};
	return { server, tcp, tableTcp, http, tableHttp, postgresql, prometheus, stop };
}

/** Sends bytes as they are, and gives what comes back until the server closes or is silent for a moment. */
export function talk(port: number, text: string, quiet = 150): Promise<string> {
	return new Promise((done, failed) => {
		const chunks: Buffer[] = [];
		const socket = connect(port, "127.0.0.1", () => socket.write(text, "latin1"));
		const end = (): void => {
			clearTimeout(timer);
			socket.destroy();
			done(Buffer.concat(chunks).toString("latin1"));
		};
		let timer = setTimeout(end, 3000);
		socket.on("data", (chunk) => {
			chunks.push(chunk);
			clearTimeout(timer);
			timer = setTimeout(end, quiet);
		});
		socket.on("close", end);
		socket.on("error", failed);
	});
}
