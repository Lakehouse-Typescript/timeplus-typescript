import assert from "node:assert/strict";
import { connect } from "node:net";
import { after, before, describe, it } from "node:test";
import { startServer, type TestServer } from "./support.ts";

function message(type: string, body: string): Buffer {
	const bytes = Buffer.from(`${type}\0\0\0\0${body}`, "latin1");
	bytes.writeInt32BE(bytes.length - type.length, type.length);
	return bytes;
}

const startup = (user: string) => message("", `\0\x03\0\0user\0${user}\0database\0default\0\0`);

/** Sends messages and gives those that come back, as their letters with their bodies, until the server ends the connection. */
function talkPostgres(port: number, messages: readonly Buffer[]): Promise<[type: string, body: string][]> {
	return new Promise((done, failed) => {
		const chunks: Buffer[] = [];
		const socket = connect(port, "127.0.0.1", () => socket.write(Buffer.concat(messages)));
		socket.on("data", (chunk) => chunks.push(chunk as Buffer));
		socket.on("error", failed);
		socket.on("end", () => {
			const all = Buffer.concat(chunks);
			const found: [string, string][] = [];
			for (let at = 0; at < all.length; ) {
				const size = all.readInt32BE(at + 1);
				found.push([all.toString("latin1", at, at + 1), all.toString("latin1", at + 5, at + 1 + size)]);
				at += 1 + size;
			}
			socket.end();
			done(found);
		});
	});
}

describe("protocol of PostgreSQL", () => {
	let server: TestServer;
	before(async () => {
		server = await startServer();
	});
	after(() => server.stop());

	const quit = message("X", "");
	const logIn = [startup("proton"), message("p", "proton@t+\0")];

	it("greets, answers queries and says goodbye", async () => {
		const query = message("Q", "select to_int32(number) as n, 'x' as s from numbers(2)\0");
		const answers = await talkPostgres(server.postgresql, [...logIn, query, message("Q", "BEGIN\0"), quit]);
		assert.deepEqual(answers, [
			["R", "\0\0\0\x03"],
			["R", "\0\0\0\0"],
			["S", "client_encoding\0UTF8\0"],
			["S", "server_version\x003.0.33\0"],
			["S", "server_encoding\0UTF8\0"],
			["S", "DateStyle\0ISO\0"],
			["K", "\0\0\0\0\0\0\0\0"],
			["Z", "I"],
			["T", "\0\x02n\0\0\0\0\0\0\0\0\0\0\x17\0\x04\xff\xff\xff\xff\0\0s\0\0\0\0\0\0\0\0\0\x04\x13\xff\xff\xff\xff\xff\xff\0\0"],
			["D", "\0\x02\0\0\0\x010\0\0\0\x01x"],
			["D", "\0\x02\0\0\0\x011\0\0\0\x01x"],
			["C", "SELECT 0\0"],
			["Z", "I"],
			["C", "BEGIN 0\0"],
			["Z", "I"],
		]);
	});

	it("ends the connection after an error", async () => {
		const answers = await talkPostgres(server.postgresql, [...logIn, message("P", "\0select 1\0\0\0"), message("Q", "selec\0")]);
		assert.deepEqual(answers.slice(8, 10), [
			["E", "SERROR\0C0A000\0Mproton doesn't support extended query mechanism\0\0"],
			["Z", "I"],
		]);
		assert.match(
			answers[10]![1],
			/^SERROR\0C2F000\0MQuery execution failed\.\nDB::Exception: Syntax error: failed at position 1 \('selec'\)/,
		);
		assert.equal(answers.length, 11);
	});

	it("lets nobody in without the password", async () => {
		assert.deepEqual(await talkPostgres(server.postgresql, [startup("proton"), message("p", "x\0")]), [
			["R", "\0\0\0\x03"],
			["E", "SERROR\0C28P01\0MInvalid user or password\0\0"],
		]);
		assert.deepEqual(await talkPostgres(server.postgresql, [startup("nobody")]), []);
	});
});
