/**
 * Results that are bigger than the memory for clients that read slowly, and uploads that come faster than they can be written.
 * What the server holds in memory must stay small in all cases, and it must be fast again as soon as the client is. The speeds over HTTP
 * are those of the bytes that arrive; compressed ones stand for many more (`output-speed.ts` counts these).
 *
 * node conformance/slow-readers.ts --folder=/tmp/slow [--program=…] [--port=27300] [--only=HTTP]
 */

import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { request } from "node:http";
import { connect, type Socket } from "node:net";
import { parseArgs } from "node:util";
import { TcpLink } from "../src/client/link.ts";
import type { Block } from "../src/common/block.ts";
import { Settings } from "../src/common/settings.ts";
import { ServerProcess, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		folder: { type: "string", default: "/tmp/slow" },
		program: { type: "string" },
		port: { type: "string", default: "27300" },
		only: { type: "string", default: "" },
	},
});
const port = Number(options.port);
const isReal = options.program !== undefined && !options.program.endsWith("js");
const server = new ServerProcess({ folder: options.folder!, port, program: options.program, nodeOptions: ["--max-old-space-size=2000"] });
/** A real Proton holds more, since it works on a block in each thread. */
const mostMemory = isReal ? 1000 : 250;
const authorization = `Basic ${btoa("proton:proton@t+")}`;

let failures = 0;
function check(isGood: boolean, what: string): void {
	if (!isGood) failures++;
	console.log(`${isGood ? "ok  " : "BAD "} ${what}`);
}

/** Memory of the server in MB, as the system sees it. */
const memory = (): number => Math.round(Number(execFileSync("ps", ["-o", "rss=", "-p", String(server.pid)])) / 1024);

async function isIdle(): Promise<boolean> {
	for (let i = 0; i < 50; i++) {
		if ((await server.run("select count() from system.processes where query not like '%system.processes%'")) === "0") return true;
		await sleep(100);
	}
	return false;
}

/** Something that gives bytes, at a speed that can be set in MB per second. */
interface Reader {
	bytes: number;
	speed: number;
	close(): void;
}

function throttled(socket: Socket): Reader {
	const reader: Reader = { bytes: 0, speed: 0, close: () => socket.destroy() };
	let allowed = 0;
	socket.on("data", (part) => {
		reader.bytes += part.length;
		allowed -= part.length;
		if (allowed <= 0) socket.pause();
	});
	const timer = setInterval(() => {
		allowed = Math.min(allowed, 0) + reader.speed * 1e5;
		if (allowed > 0) socket.resume();
	}, 100);
	socket.on("error", () => {});
	socket.on("close", () => clearInterval(timer));
	return reader;
}

const sql = "select number, to_string(number) as s, repeat('abc', 20) as r from numbers(10000000000)";

function overHttp(format: string, parameters = "", headers: readonly string[] = []): Reader {
	const socket = connect(port, "127.0.0.1");
	const text = `${sql} format ${format}`;
	const head = [
		`POST /?${parameters} HTTP/1.1`,
		"Host: localhost",
		`Authorization: ${authorization}`,
		...headers,
		`Content-Length: ${text.length}`,
	];
	socket.write(`${head.join("\r\n")}\r\n\r\n${text}`);
	return throttled(socket);
}

async function overPostgres(): Promise<Reader> {
	const socket = connect(port + 4, "127.0.0.1");
	const message = (kind: string, body: string): Buffer => {
		const length = Buffer.alloc(4);
		length.writeInt32BE(body.length + 4);
		return Buffer.concat([Buffer.from(kind), length, Buffer.from(body, "latin1")]);
	};
	const answer = (): Promise<unknown> => new Promise((done) => socket.once("data", done));
	socket.write(message("", "\0\x03\0\0user\0proton\0database\0default\0\0"));
	await answer();
	socket.write(message("p", "proton@t+\0"));
	await answer();
	socket.write(message("Q", `${sql}\0`));
	return throttled(socket);
}

async function openLink(isCompressed: boolean): Promise<TcpLink> {
	const link = new TcpLink({
		addresses: [{ host: "127.0.0.1", port: server.tcpPort }],
		user: "proton",
		password: "proton@t+",
		database: "default",
		quotaKey: "",
		isCompressed,
		connectTimeout: 10_000,
	});
	await link.open();
	return link;
}

/** Bytes of a block in memory. */
const sizeOf = ({ columns }: Block): number => columns.reduce((sum, { column }) => sum + column.byteSize(), 0);

const send = (link: TcpLink, text: string): Promise<void> =>
	link.sendQuery({ text, id: "", settings: new Settings(), parameters: new Map() });

/** The blocks of the native protocol count with the bytes of their columns. */
async function overTcp(isCompressed: boolean): Promise<Reader> {
	const link = await openLink(isCompressed);
	await send(link, sql);
	await link.sendBlock(undefined);
	let isOpen = true;
	const reader: Reader = {
		bytes: 0,
		speed: 0,
		close: () => {
			isOpen = false;
			link.close();
		},
	};
	const read = async (): Promise<void> => {
		let allowed = 0;
		let last = performance.now();
		while (isOpen) {
			const now = performance.now();
			allowed = Math.min(allowed + reader.speed * (now - last) * 1e3, reader.speed * 1e6);
			last = now;
			if (allowed <= 0) {
				await sleep(20);
				continue;
			}
			const packet = await link.receive();
			if (packet.kind !== "data") continue;
			const size = sizeOf(packet.block);
			reader.bytes += size;
			allowed -= size;
		}
	};
	read().catch(() => {});
	return reader;
}

/** Reads slowly for a while, then as fast as it can. */
async function read(name: string, open: () => Reader | Promise<Reader>, speed: number): Promise<void> {
	const before = memory();
	const reader = await open();
	reader.speed = speed;
	let most = before;
	for (let i = 0; i < 12; i++) {
		await sleep(500);
		most = Math.max(most, memory());
	}
	const slowly = reader.bytes / 6e6;
	const start = reader.bytes;
	reader.speed = 1e6;
	await sleep(4000);
	const fast = (reader.bytes - start) / 4e6;
	reader.close();
	const isGone = await isIdle();
	check(
		most - before < mostMemory && fast > slowly * 2 && isGone,
		`${name}: ${slowly.toFixed(1)} MB/s for a slow reader, then ${fast.toFixed(0)} MB/s; memory ${before} MB, at most ${most} MB`,
	);
}

/** Sends as much as the server takes in a few seconds to a table that takes 100,000 rows in a second. */
async function write(name: string, run: (isEnough: () => boolean) => Promise<number>): Promise<void> {
	await server.run("drop stream if exists slow");
	await server.run("create stream slow (a uint64, b string, c uint8 materialized sleep_each_row(0.00001)) engine = Null");
	await server.run("select 1");
	const before = memory();
	let most = before;
	const begin = performance.now();
	const timer = setInterval(() => {
		most = Math.max(most, memory());
	}, 500);
	const megabytes = (await run(() => performance.now() - begin > 8000)) / 1e6;
	clearInterval(timer);
	check(
		most - before < mostMemory,
		`${name}: took ${megabytes.toFixed(0)} MB in ${((performance.now() - begin) / 1000).toFixed(1)} s; memory ${before} MB, at most ${most} MB`,
	);
	check(await isIdle(), `${name}: the insert has ended`);
}

async function uploadHttp(isEnough: () => boolean): Promise<number> {
	const lines = Buffer.from(Array.from({ length: 1000 }, (_, i) => `${i}\t${"text ".repeat(20)}${i}\n`).join(""));
	let bytes = 0;
	const query = encodeURIComponent("insert into slow (a, b) format TabSeparated");
	const upload = request(`${server.url}/?query=${query}`, { method: "POST", headers: { authorization } });
	const answer = new Promise<number>((done, fail) => {
		upload.once("error", fail);
		upload.once("response", (response) => {
			response.resume();
			done(response.statusCode ?? 0);
		});
	});
	while (!isEnough()) {
		bytes += lines.length;
		if (!upload.write(lines)) await Promise.race([new Promise((done) => upload.once("drain", done)), sleep(500)]);
	}
	upload.end();
	check((await answer) === 200, "the upload is answered with 200");
	return bytes;
}

async function uploadTcp(isEnough: () => boolean): Promise<number> {
	const link = await openLink(true);
	await send(link, "select number as a, repeat('text ', 20) as b from numbers(65409)");
	await link.sendBlock(undefined);
	let block: Block | undefined;
	for (let packet = await link.receive(); packet.kind !== "end"; packet = await link.receive()) {
		if (packet.kind === "data" && packet.block.rows > 0) block = packet.block;
	}
	await send(link, "insert into slow (a, b) values");
	await link.sendBlock(undefined);
	let bytes = 0;
	while (!isEnough()) {
		await link.sendBlock(block);
		bytes += sizeOf(block!);
	}
	await link.sendBlock(undefined);
	for (;;) {
		const packet = await link.receive();
		if (packet.kind === "exception") throw new Error(packet.error.text);
		if (packet.kind === "end") break;
	}
	link.close();
	return bytes;
}

rmSync(options.folder!, { recursive: true, force: true });
await server.start();
try {
	const works: readonly (readonly [name: string, run: (name: string) => Promise<void>])[] = [
		["HTTP, TabSeparated", (name) => read(name, () => overHttp("TabSeparated"), 2)],
		["HTTP, Native", (name) => read(name, () => overHttp("Native"), 2)],
		[
			"HTTP, compressed with gzip",
			(name) => read(name, () => overHttp("JSONEachRow", "enable_http_compression=1", ["Accept-Encoding: gzip"]), 0.2),
		],
		["HTTP, compressed blocks of LZ4", (name) => read(name, () => overHttp("Native", "compress=1"), 0.2)],
		["native protocol", (name) => read(name, () => overTcp(false), 2)],
		["native protocol with LZ4", (name) => read(name, () => overTcp(true), 2)],
		["PostgreSQL", (name) => read(name, overPostgres, 2)],
		["upload over HTTP", (name) => write(name, uploadHttp)],
		["upload over the native protocol", (name) => write(name, uploadTcp)],
	];
	for (const [name, run] of works) if (name.includes(options.only!)) await run(name);
} finally {
	await server.stop();
}
process.exit(failures > 0 ? 1 : 0);
