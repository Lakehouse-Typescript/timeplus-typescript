import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type RequestOptions, request } from "node:https";
import { connect as connectPlainly } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { connect, type TLSSocket } from "node:tls";
import { TcpLink } from "../../src/client/link.ts";
import { ClientTls } from "../../src/client/tls.ts";
import { Configuration } from "../../src/server/config/node.ts";
import { parseXml } from "../../src/server/config/xml.ts";
import { selfSigned } from "./certificate.ts";
import { startServer, type TestServer, talk } from "./support.ts";

const secure = ["tcp", "http", "table_http"].map((name) => [`node.${name}.is_tls_port`, "true"]);

describe("encrypted connections", () => {
	const [own, stranger] = [selfSigned("localhost"), selfSigned("somebody")];
	let folder: string;
	let server: TestServer;
	const start = (options: Readonly<Record<string, string>>): Promise<TestServer> =>
		startServer({
			...Object.fromEntries(secure),
			"openSSL.server.certificateFile": join(folder, "server.crt"),
			"openSSL.server.privateKeyFile": join(folder, "server.key"),
			"openSSL.server.loadDefaultCAFile": "false",
			...options,
		});
	before(async () => {
		folder = mkdtempSync(join(tmpdir(), "tls-test-"));
		writeFileSync(join(folder, "server.crt"), own.certificate);
		writeFileSync(join(folder, "server.key"), own.key);
		server = await start({ "openSSL.server.verificationMode": "none" });
	});
	after(async () => {
		await server.stop();
		rmSync(folder, { recursive: true });
	});

	const get = (port: number, options: RequestOptions = {}, query = "select 1"): Promise<string> =>
		new Promise((done, failed) => {
			const path = `/?user=proton&password=proton%40t%2B&query=${encodeURIComponent(query)}`;
			const call = request({ port, path, ca: own.certificate, ...options });
			call.on("error", failed);
			call.on("response", (answer) => {
				const texts: Buffer[] = [];
				answer.on("data", (text: Buffer) => texts.push(text));
				answer.on("end", () => done(Buffer.concat(texts).toString()));
			});
			call.end();
		});

	it("serves the ports that the configuration says", async () => {
		assert.equal(await get(server.http), "1\n");
		assert.equal(await get(server.tableHttp), "1\n");
		assert.equal(await talk(server.http, "GET /proton/ping HTTP/1.1\r\n\r\n"), "");
	});

	it("tells browsers to come back over encrypted connections only", async () => {
		const field = (): Promise<string | undefined> =>
			new Promise((done, failed) => {
				const call = request({ port: server.http, path: "/proton/ping", ca: own.certificate, agent: false }, (answer) => {
					done(answer.resume().headers["strict-transport-security"]);
				});
				call.on("error", failed).end();
			});
		assert.equal(await field(), undefined);
		server.server.engine.settings.set("hsts_max_age", "31536000");
		assert.equal(await field(), "max-age=31536000");
	});

	it("sends an alert to a native client that does not encrypt", async () => {
		assert.equal(await talk(server.tcp, "\0\x0dproton client\x03\0"), "\x15\x03\x03\0\x02\x02\x16");
	});

	it("knows the ports by other names", async () => {
		const names = ["tcp_secure", "table_tcp", "https", "table_https"].map((name) => `get_server_port('${name}.port')`);
		const { tcp, tableTcp, http, tableHttp } = server;
		assert.equal(await get(server.http, {}, `select [${names}], tcp_port()`), `[${[tcp, tableTcp, http, tableHttp]}]\t${tcp}\n`);
	});

	it("lets clients of PostgreSQL change to encryption", async () => {
		const plain = connectPlainly(server.postgresql, "127.0.0.1");
		plain.write(Buffer.from("0000000804d2162f", "hex"));
		assert.equal(String(await new Promise((done) => plain.once("data", done))), "S");
		const socket = await new Promise<TLSSocket>((done) => {
			const socket = connect({ socket: plain, ca: own.certificate, servername: "localhost" }, () => done(socket));
		});
		const body = Buffer.from("\0\x03\0\0user\0proton\0\0", "latin1");
		socket.write(Buffer.concat([Buffer.from([0, 0, 0, body.length + 4]), body]));
		assert.equal(String(await new Promise((done) => socket.once("data", done))).slice(0, 1), "R");
		socket.destroy();
	});

	it("wants a certificate from clients if it is told to", async () => {
		writeFileSync(join(folder, "client.crt"), stranger.certificate);
		const strict = await start({ "openSSL.server.verificationMode": "strict", "openSSL.server.caConfig": join(folder, "client.crt") });
		try {
			assert.equal(await get(strict.http, { key: stranger.key, cert: stranger.certificate }), "1\n");
			await assert.rejects(get(strict.http));
			await assert.rejects(get(strict.http, { key: own.key, cert: own.certificate }));
		} finally {
			await strict.stop();
		}
	});

	it("asks other servers as the configuration says", async () => {
		const address = `https://localhost:${server.http}/?user=proton&password=proton%40t%2B&query=select%205`;
		const queries = [
			`select dummy + 5 from remote_secure('localhost:${server.tcp}', system.one, 'proton', 'proton@t+')`,
			`select a from url('${address}', 'TSV', 'a int32')`,
		];
		const answers: string[] = [];
		const settings = [
			["loadDefaultCAFile", "false"],
			["caConfig", join(folder, "server.crt")],
			["verificationMode", "none"],
		];
		for (const [name, value] of settings) {
			const asking = await start({ [`openSSL.client.${name}`]: value! });
			for (const query of queries) answers.push(await get(asking.http, {}, query));
			await asking.stop();
		}
		assert.match(answers[0]!, /certificate verify failed/);
		assert.equal(
			answers[1],
			"Poco::Exception. Code: 1000, e.code() = 0, SSL Exception: error:0A000086:SSL routines::certificate verify failed (version 3.0.33)\n",
		);
		assert.deepEqual(answers.slice(2), ["5\n", "5\n", "5\n", "5\n"]);
	});

	it("fills dictionaries from other servers as the configuration says", async () => {
		const structure = "(id uint64, name string) PRIMARY KEY id LAYOUT(FLAT()) LIFETIME(0)";
		const answers: string[] = [];
		const settings = [
			["loadDefaultCAFile", "false"],
			["caConfig", join(folder, "server.crt")],
			["invalidCertificateHandler.name", "AcceptCertificateHandler"],
		];
		for (const [name, value] of settings) {
			const asking = await start({ [`openSSL.client.${name}`]: value! });
			for (const kind of ["CLICKHOUSE", "TIMEPLUS"]) {
				const login = `HOST 'localhost' PORT ${server.tcp} USER 'proton' PASSWORD 'proton@t+' SECURE 1`;
				const source = `${kind}(${login} QUERY 'SELECT to_uint64(1), \\'one\\'')`;
				await get(asking.http, { method: "POST" }, `CREATE DICTIONARY ${kind} ${structure} SOURCE(${source})`);
				answers.push(await get(asking.http, {}, `SELECT dict_get('${kind}', 'name', to_uint64(1))`));
			}
			await asking.stop();
		}
		assert.match(answers[0]!, /certificate/);
		assert.match(answers[1]!, /certificate/);
		// A server of Timeplus answers clients of ClickHouse in a form that they do not know, but it does answer.
		for (const i of [2, 4]) assert.match(answers[i]!, /Unknown serialization kind/);
		for (const i of [3, 5]) assert.equal(answers[i], "one\n");
	});

	it("has a client that looks at the certificate of the server", async () => {
		const questions: string[] = [];
		const open = async (options: string, answer?: boolean): Promise<string> => {
			const config = new Configuration(parseXml(`<config><openSSL><client>${options}</client></openSSL></config>`, "client.xml"));
			const ask = async (question: string): Promise<boolean> => {
				questions.push(question);
				return answer!;
			};
			const link = new TcpLink({
				addresses: [{ host: "localhost", port: server.tcp }],
				user: "proton",
				password: "proton@t+",
				database: "",
				quotaKey: "",
				isCompressed: undefined,
				connectTimeout: 5000,
				tls: new ClientTls(config, answer === undefined ? undefined : ask),
			});
			try {
				await link.open();
				return link.version;
			} finally {
				link.close();
			}
		};
		const refused = { message: /^SSL Exception: error:0A000086:SSL routines::certificate verify failed \(localhost:\d+\)$/ };
		await assert.rejects(open(""), refused);
		await assert.rejects(open("", false), refused);
		assert.equal(await open("", true), "3.0.33");
		assert.match(questions[1]!, /Issuer Name: {2}\/CN=localhost\n.*\n\nThe certificate yielded the error: self-signed certificate\n/);
		assert.equal(await open("<verificationMode>none</verificationMode>"), "3.0.33");
		assert.equal(await open(`<caConfig>${join(folder, "server.crt")}</caConfig>`), "3.0.33");
		assert.equal(questions.length, 2);
	});
});
