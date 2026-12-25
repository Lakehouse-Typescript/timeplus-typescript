import assert from "node:assert/strict";
import { connect, type Socket } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { ByteWriter } from "../../src/common/bytes.ts";
import { ByteInput } from "../../src/server/wire/byte-input.ts";
import { ByteOutput } from "../../src/server/wire/byte-output.ts";
import { emptyClientInfo, writeClientInfo } from "../../src/server/wire/client-info.ts";
import { startServer, type TestServer, talk } from "./support.ts";

/** Before blocks of events, which come with every query. */
const REVISION = 54450;

/** Speaks the native protocol by hand, to see when things come. */
class Client {
	readonly #socket: Socket;
	readonly closed: Promise<void>;
	#text = "";

	constructor(port: number) {
		this.#socket = connect(port, "127.0.0.1");
		this.#socket.on("data", (bytes) => {
			this.#text += bytes.toString("latin1");
		});
		this.closed = new Promise((done) => this.#socket.once("close", () => done()));
		this.#send((output) => {
			output.varUInt(0);
			output.string("proton client");
			for (const number of [3, 0, REVISION]) output.varUInt(number);
			for (const text of ["", "proton", "proton@t+"]) output.string(text);
		});
	}

	#send(write: (output: ByteWriter) => void): void {
		const output = new ByteWriter();
		write(output);
		this.#socket.write(output.copy());
	}

	query(sql: string, settings: Readonly<Record<string, number>> = {}): void {
		this.#send((output) => {
			output.varUInt(1);
			output.string("");
			writeClientInfo(output, { ...emptyClientInfo(), queryKind: 1, initialAddress: "0.0.0.0:0" });
			for (const [name, value] of Object.entries(settings)) {
				output.string(name);
				output.varUInt(1);
				output.string(String(value));
			}
			for (const text of ["", ""]) output.string(text);
			output.varUInt(2);
			output.varUInt(0);
			output.string(sql);
			// An empty block.
			output.varUInt(2);
			output.string("");
			for (const byte of [1, 0, 2, 255, 255, 255, 255, 0, 0, 0]) output.u8(byte);
		});
	}

	/** Milliseconds until a text has come, which is taken off. */
	async until(text: string): Promise<number> {
		const start = performance.now();
		while (!this.#text.includes(text)) await new Promise((done) => setTimeout(done, 5));
		this.#text = this.#text.slice(this.#text.indexOf(text) + text.length);
		return performance.now() - start;
	}

	end(): void {
		this.#socket.destroy();
	}
}

describe("how long a server waits", () => {
	let server: TestServer;
	before(async () => {
		server = await startServer();
		server.server.engine.settings.set("http_receive_timeout", "1");
	});
	after(() => server.stop());

	it("closes connections on which nothing happens", async () => {
		const client = new Client(server.tcp);
		client.query("SELECT 1 AS first", { idle_connection_timeout: 1 });
		await client.until("first");
		const start = performance.now();
		await client.closed;
		assert.ok(performance.now() - start > 700);
	});

	it("does not wait for blocks for ever", async () => {
		const client = new Client(server.tcp);
		client.query("CREATE STREAM t (n int32) ENGINE = Memory");
		client.query("INSERT INTO t (n) FORMAT Native", { receive_timeout: 1 });
		await client.until("DB::NetException: Timeout exceeded while receiving data from client. Waited for 2 seconds, timeout is 1 seconds.");
		client.end();
		const text = "POST /?user=proton&password=proton@t%2B HTTP/1.1\r\nContent-Length: 20\r\n\r\nSELECT 1";
		assert.match(
			await talk(server.http, text),
			/DB::NetException: Timeout exceeded while reading from socket \(127\.0\.0\.1:\d+, 1000 ms\)/,
		);
	});

	it("can be slow, so that clients see what they do then", async () => {
		const client = new Client(server.tcp);
		client.query("SELECT 1 AS first", { sleep_after_receiving_query_ms: 300 });
		assert.ok((await client.until("first")) < 290, "the setting counts from the next query on");
		client.query("SELECT 2 AS second");
		assert.ok((await client.until("second")) > 290);
		client.query("SELECT number AS third FROM numbers(4)", { sleep_in_send_data_ms: 150, max_block_size: 2 });
		await client.until("third");
		assert.ok((await client.until("third")) > 140);
		assert.ok((await client.until("third")) > 140);
		client.query("SELECT 4 AS fourth", { unknown_packet_in_send_data: 2 });
		await client.until("fourth");
		await client.until(`${"\xff".repeat(8)}\x7f\x01\0\x01\0\x02`);
		client.end();
	});
});

it("ends connections to clients that take nothing", async () => {
	const socket = new Writable({ highWaterMark: 1, write: () => {} });
	const output = new ByteOutput(socket as unknown as Socket);
	output.timeout = 20;
	await output.send(new Uint8Array(9));
	assert.equal(socket.destroyed, true);
});

it("throws if bytes are missing for too long", async () => {
	const input = new ByteInput(new PassThrough() as unknown as Socket);
	input.patience = { milliseconds: 10, address: "a:1" };
	await assert.rejects(input.u8(), { message: "Timeout exceeded while reading from socket (a:1, 10 ms)" });
	assert.equal(await input.wait(1, 10), false);
});
