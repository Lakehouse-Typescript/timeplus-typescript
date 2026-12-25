/**
 * Runs statements about external streams and tables here and on a real Proton, and shows those whose answers differ. Both use the same
 * servers, each with places of its own there, and read what the other one has written:
 * `node conformance/external.ts --kafka=localhost:9092 --kafka-topics=bin/kafka-topics.sh --nats=nats://localhost:4222
 * --pulsar=pulsar://localhost:6650 --s3=http://localhost:9000,bucket,key,secret --http [--only=text]`.
 * Only what is given is compared. The address of Proton is in `PROTON_URL`; it should be one that nobody else needs.
 */

import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { decodeUtf8, encodeUtf8, stringToBytes } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { NatsConnection } from "../src/connectors/nats/connection.ts";
import { NodeHost } from "../src/connectors/node-host.ts";
import { LocalEngine } from "../src/engine.ts";
import { Session } from "../src/interpreter/context.ts";
import { externalCases } from "./external-cases.ts";
import { runInSession } from "./local.ts";
import { reference } from "./reference.ts";

const text = { type: "string" } as const;
const { values: options } = parseArgs({
	options: { kafka: text, "kafka-topics": text, nats: text, pulsar: text, s3: text, http: { type: "boolean" }, only: text },
});

const run = `x${Date.now().toString(36)}`;
const [here, there] = [`${run}a`, `${run}b`];
const format = "TabSeparated";
const longest = 20_000;

const engine = new LocalEngine({ host: new NodeHost(), web: { fetch, streamsBodies: true } });
await engine.start();
const session = new Session(engine, "proton");

/** What differs by chance or by the side. */
const plain = (answer: string): string =>
	answer
		.replace(/ \(version [^)]*\)/g, "")
		.replaceAll(here, "SIDE")
		.replaceAll(there, "SIDE")
		.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "UUID")
		.trimEnd();

function inTime(work: Promise<string>): Promise<string> {
	return Promise.race([work, new Promise<string>((done) => setTimeout(done, longest, "no answer").unref())]);
}

async function ours(sql: string): Promise<string> {
	try {
		return new TextDecoder().decode(await runInSession(session, encodeUtf8(sql), format));
	} catch (error) {
		return decodeUtf8(toDbError(error).display());
	}
}

/** Proton does not notice that nobody waits for an answer any more, so that a query needs an end of its own. */
async function theirs(sql: string): Promise<string> {
	const ask = async (): Promise<string> => (await reference(sql, format, { max_execution_time: String((2 * longest) / 1000) })).text;
	try {
		return await ask();
	} catch (error) {
		// The connection was closed because it had been idle for too long.
		if (!(error instanceof TypeError)) throw error;
		return ask();
	}
}

/** Headers that no table has asked for. */
const ofClient = new Set([
	"accept",
	"accept-encoding",
	"accept-language",
	"connection",
	"host",
	"keep-alive",
	"sec-fetch-mode",
	"user-agent",
]);

/** Requests that a web server has got, by their side. */
const requests = new Map<string, string[]>();

async function startRecorder(): Promise<Server> {
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const side = /x\w+?[ab](?=\/)/.exec(request.url!)?.[0] ?? "";
		const headers = Object.entries(request.headers).filter(([name]) => !ofClient.has(name));
		const list = requests.get(side) ?? [];
		requests.set(side, list);
		const lines = headers.sort(([a], [b]) => (a < b ? -1 : 1)).map((line) => line.join(": "));
		const body = Buffer.concat(chunks);
		const text = (request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body).toString("latin1");
		list.push([`${request.method} ${request.url}`, ...lines, text].join("\n"));
		response.end();
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return server;
}

const recorder = options.http ? await startRecorder() : undefined;

function settingsOf(system: string): string | undefined {
	switch (system) {
		case "kafka":
			return options.kafka && `type = 'kafka', brokers = '${options.kafka}'`;
		case "nats":
			return options.nats && `type = 'nats_jetstream', url = '${options.nats}'`;
		case "pulsar":
			return options.pulsar && `type = 'pulsar', service_url = '${options.pulsar}'`;
		case "s3": {
			const [endpoint, bucket, key, secret] = (options.s3 ?? "").split(",");
			// Without keys Proton would look for some on this machine.
			if (!key || !secret) return undefined;
			const keys = `access_key_id = '${key}', secret_access_key = '${secret}', region = 'us-east-1'`;
			return `type = 's3', endpoint = '${endpoint}', bucket = '${bucket}', ${keys}`;
		}
		default:
			return recorder && `type = 'http', url = 'http://127.0.0.1:${(recorder.address() as AddressInfo).port}`;
	}
}

async function makeNatsStream(url: string): Promise<void> {
	const connection = await NatsConnection.open({ host: new NodeHost(), url, mostReconnects: 1, reconnectWait: 100, log: () => {} });
	const stream = { name: "EXT", subjects: ["ext.>"], storage: "memory" };
	await connection.request("$JS.API.STREAM.CREATE.EXT", stringToBytes(JSON.stringify(stream)), 3000);
	await connection.drain();
}

function makeTopics(topics: Readonly<Record<string, number>>): void {
	const tool = options["kafka-topics"];
	if (!tool) throw new Error("--kafka-topics is needed to make topics");
	for (const [name, partitions] of Object.entries(topics)) {
		for (const side of [here, there]) {
			const topic = name.replaceAll("{s}", side);
			const facts = ["--topic", topic, "--partitions", String(partitions), "--replication-factor", "1", "--config", "retention.ms=-1"];
			execFileSync(tool, ["--bootstrap-server", options.kafka!, "--create", ...facts], { stdio: "ignore" });
		}
	}
}

const shown = (answer: string): string => answer.slice(0, 600).replaceAll("\n", "\n            ");

if (options.nats) await makeNatsStream(options.nats);
let different = 0;
for (const [system, cases] of Object.entries(externalCases)) {
	const to = settingsOf(system);
	if (!to) continue;
	let [same, all] = [0, 0];
	const compare = (title: string, [a, b]: readonly [string, string]): void => {
		all++;
		if (plain(a) === plain(b)) same++;
		else console.log(`${title}\n    here:   ${shown(plain(a))}\n    Proton: ${shown(plain(b))}`);
	};
	for (const [name, { topics, statements }] of Object.entries(cases)) {
		if (options.only && !`${system} ${name}`.includes(options.only)) continue;
		if (topics) makeTopics(topics);
		for (const statement of statements) {
			const sql = statement.replace("{to}", to);
			const forSide = (side: string, other: string): string => sql.replaceAll("{s}", side).replaceAll("{o}", other);
			compare(statement, await Promise.all([inTime(ours(forSide(here, there))), inTime(theirs(forSide(there, here)))]));
			if (requests.size === 0) continue;
			compare(`requests of ${statement}`, [here, there].map((side) => (requests.get(side) ?? []).join("\n\n")) as [string, string]);
			requests.clear();
		}
	}
	console.log(`${system}: ${same} of ${all} are the same`);
	different += all - same;
}
recorder?.close();
await engine.stop();
process.exit(different > 0 ? 1 : 0);
