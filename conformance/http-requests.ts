/**
 * Sends requests of HTTP, byte for byte the same, to a real Proton and to the server of this project and compares the answers with their
 * headers: `node conformance/http-requests.ts --folder=/tmp/pair [--cases=queries,data,silent,rest] [--only=text] [--show]`.
 * The other options are in `server-pair.ts`. With `--show` all answers of the real server are shown.
 */

import { connect } from "node:net";
import { parseArgs } from "node:util";
import { type RawRequest, requests } from "./http-cases.ts";
import { restRequests } from "./rest-cases.ts";
import { Comparison, pairOptions, startPair, withoutChance } from "./server-pair.ts";

const { values: options } = parseArgs({
	options: { ...pairOptions, cases: { type: "string", default: "queries,data,silent,rest" }, show: { type: "boolean", default: false } },
});

/** Whether an answer is there to its end, as far as its headers say. */
function isWhole(answer: string): boolean {
	const end = answer.indexOf("\r\n\r\n") + 4;
	const length = /^Content-Length: (\d+)/im.exec(answer.slice(0, end))?.[1];
	return length === undefined ? answer.endsWith("\r\n0\r\n\r\n") : answer.length >= end + Number(length);
}

/** Sends bytes and gives what comes back until the connection closes, or nothing more has come for a while. */
function ask(port: number, { text, quiet = 400, most = 20_000 }: RawRequest): Promise<string> {
	return new Promise((done) => {
		const chunks: Buffer[] = [];
		const socket = connect(port, "127.0.0.1", () => socket.write(text, "latin1"));
		// The first byte may take longer than the others.
		let timer = setTimeout(end, 5000, "open");
		const last = setTimeout(end, most, "open");
		function end(how: string): void {
			clearTimeout(timer);
			clearTimeout(last);
			socket.destroy();
			done(`${Buffer.concat(chunks).toString("latin1")}‹${how}›`);
		}
		socket.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
			clearTimeout(timer);
			// The connection is closed or another answer comes a little after the end.
			timer = setTimeout(end, isWhole(Buffer.concat(chunks).toString("latin1")) ? 200 : quiet, "open");
		});
		socket.on("close", () => end("closed"));
		socket.on("error", () => end("closed"));
	});
}

/** Puts the chunks of answers together, because servers may cut them where they like. A `‹whole›` says that the last chunk has come. */
function withoutChunks(answer: string): string {
	const head = /Transfer-Encoding: chunked\r\n(?:[^\r]+\r\n)*\r\n/i.exec(answer);
	if (!head) return answer;
	let at = head.index + head[0].length;
	let text = answer.slice(0, at);
	for (;;) {
		const size = /^([0-9A-Fa-f]+)\r\n/.exec(answer.slice(at, at + 20));
		if (!size) return text + answer.slice(at);
		const length = Number.parseInt(size[1]!, 16);
		at += size[0].length;
		text += answer.slice(at, at + length);
		at += length + 2;
		if (length === 0) return `${text}‹whole›${withoutChunks(answer.slice(at))}`;
	}
}

const all: Readonly<Record<string, readonly RawRequest[]>> = { ...requests, rest: restRequests };
const comparison = new Comparison();
const pair = await startPair(options);
try {
	for (const group of options.cases.split(",")) {
		for (const request of all[group]!) {
			if (!`${request.name} ${request.text}`.includes(options.only)) continue;
			const [real, ours] = await pair.both(async (server) => {
				const answer = await ask(Number(new URL(server.url).port), request);
				return (
					withoutChance(withoutChunks(answer).replaceAll("\r", "\\r"), server)
						.replace(/\b1[78]\d{11}\b/g, "‹milliseconds›")
						// How many empty blocks come while nothing happens depends on the time.
						.replace(/(.{5,80}?)\1{4,}/gs, "$1‹again and again›")
				);
			});
			if (options.show) console.log(`--- ${request.name}\n${real}`);
			comparison.add(`${group}: ${request.name}`, real, ours);
		}
	}
} finally {
	await pair.stop();
}
comparison.finish();
