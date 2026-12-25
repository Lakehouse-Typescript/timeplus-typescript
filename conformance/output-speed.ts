/**
 * What results over HTTP cost: seconds of processor time of the server for a million rows, by format. `Null` is the query without an
 * output, so the difference to it is the work of the format and of the protocol.
 *
 * node conformance/output-speed.ts --folder=/tmp/speed [--program=…] [--port=27400] [--rows=1000000] [--formats=TSV,Native] [--shapes=mixed]
 *
 * With the program of a real Proton the numbers are those of Proton. Its times are of all threads together.
 *
 * With `--encodings=none,gzip,zstd,br,lz4,blocks` there is a table for compressed answers instead: how long they take, the time of the
 * processor, and the sizes before and after. What comes out of the decompression must be what the server sends without it. `blocks` stands
 * for `compress=1`. `--settings=max_threads=1` makes a real Proton keep the order of the rows, so the checksums can be compared too.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { parseArgs } from "node:util";
import { BlockDecompressor, type CompressionMethod, decompress, transformAll } from "../src/common/compression/index.ts";
import { ServerProcess } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		folder: { type: "string", default: "/tmp/speed" },
		program: { type: "string" },
		port: { type: "string", default: "27400" },
		rows: { type: "string", default: "1000000" },
		formats: { type: "string", default: "TSV,JSONEachRow,JSONCompact,RowBinary,Native" },
		shapes: { type: "string", default: "" },
		tries: { type: "string", default: "3" },
		encodings: { type: "string", default: "" },
		settings: { type: "string", default: "" },
	},
});

/** Tables by the kinds of their columns. */
const shapes: Readonly<Record<string, string>> = {
	mixed: `number AS id, to_int32(number % 100000) AS n, number / 7 AS x, concat('user ', to_string(number % 5000)) AS name,
		to_datetime64(1700000000 + number / 10, 3, 'UTC') AS time, to_low_cardinality(to_string(number % 10)) AS kind, number % 3 = 0 AS flag,
		if(number % 5 = 0, NULL, number) AS maybe, to_decimal64(number / 100, 2) AS price, [number, number + 1] AS list`,
	integers: "number AS a, to_int32(number % 100000) AS b, number * 1000000007 AS c, to_uint8(number % 200) AS d",
	floats: "number / 7 AS a, number / 100 AS b, to_float32(number / 3) AS c",
	strings: "concat('user ', to_string(number % 5000)) AS a, hex(number * 1000000007) AS b, concat('käse ', to_string(number)) AS c",
	times:
		"to_datetime64(1700000000 + number / 10, 3, 'UTC') AS a, to_datetime(1700000000 + number, 'UTC') AS b, to_date(number % 20000) AS c",
};

const server = new ServerProcess({ folder: options.folder!, port: Number(options.port), program: options.program });

/** Seconds that the process has used so far, in all its threads. */
function used(): number {
	const fields = readFileSync(`/proc/${server.pid}/stat`, "utf8")
		.replace(/^.*\) /, "")
		.split(" ");
	return (Number(fields[11]) + Number(fields[12])) / 100;
}

/** Reads the whole answer. */
function read(sql: string, encoding = "none"): Promise<Uint8Array> {
	return new Promise((done, failed) => {
		const headers = {
			authorization: `Basic ${btoa("proton:proton@t+")}`,
			...(encoding !== "none" && encoding !== "blocks" && { "accept-encoding": encoding }),
		};
		const settings = options.settings === "" ? "" : `&${options.settings}`;
		const more = encoding === "none" ? "" : encoding === "blocks" ? "&compress=1" : "&enable_http_compression=1";
		const asked = request(`${server.url}/?query_mode=table${settings}${more}`, { method: "POST", headers, agent: false }, (response) => {
			const parts: Buffer[] = [];
			response.on("data", (bytes: Buffer) => parts.push(bytes));
			response.on("end", () =>
				response.statusCode === 200 ? done(Buffer.concat(parts)) : failed(new Error(`Status ${response.statusCode} <- ${sql}`)),
			);
			response.on("error", failed);
		});
		asked.on("error", failed);
		asked.end(sql);
	});
}

interface Cost {
	/** The best of some tries. */
	readonly seconds: number;
	readonly processor: number;
	readonly bytes: Uint8Array;
}

async function measure(sql: string, encoding?: string): Promise<Cost> {
	// The first time a program compiles what it needs.
	let bytes = await read(sql, encoding);
	let [seconds, processor] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
	for (let i = 0; i < Number(options.tries); i++) {
		const [start, before] = [performance.now(), used()];
		bytes = await read(sql, encoding);
		seconds = Math.min(seconds, (performance.now() - start) / 1000);
		processor = Math.min(processor, used() - before);
	}
	return { seconds, processor, bytes };
}

const unpack = (bytes: Uint8Array, encoding: string): Uint8Array =>
	encoding === "blocks" ? transformAll(new BlockDecompressor(), bytes) : decompress(encoding as CompressionMethod, bytes);
const checksum = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex").slice(0, 12);

/** One line for each way to compress an answer. */
async function compareEncodings(query: string, name: string): Promise<void> {
	const plain = await read(query);
	const size = plain.length / 1e6;
	console.log(`${name}, ${size.toFixed(1)} MB, sha256 ${checksum(plain)}`);
	for (const encoding of options.encodings!.split(",")) {
		const { seconds, processor, bytes } = await measure(query, encoding);
		const isSame = checksum(unpack(bytes, encoding)) === checksum(plain);
		const numbers = [
			`${seconds.toFixed(2)} s`,
			`${(size / seconds).toFixed(0)} MB/s`,
			`processor ${processor.toFixed(2)} s`,
			`${(size / processor).toFixed(0)} MB/s`,
			`${(bytes.length / 1e6).toFixed(1)} MB`,
		];
		console.log(`  ${encoding.padEnd(8)}${numbers.map((text) => text.padStart(18)).join("")}${isSame ? "" : "  OTHER BYTES"}`);
	}
}

const rows = Number(options.rows);
const formats = ["Null", ...options.formats!.split(",")];
await server.start();
try {
	if (options.encodings === "")
		console.log(["seconds per million rows".padEnd(26), ...formats.map((format) => format.padStart(12))].join(""));
	for (const [shape, columns] of Object.entries(shapes)) {
		if (options.shapes !== "" && !options.shapes!.split(",").includes(shape)) continue;
		await server.run(`DROP STREAM IF EXISTS speed_${shape}`);
		await server.run(`CREATE STREAM speed_${shape} ENGINE = Memory AS SELECT ${columns} FROM numbers(${rows})`);
		if (options.encodings !== "") {
			for (const format of formats.slice(1)) await compareEncodings(`SELECT * FROM speed_${shape} FORMAT ${format}`, `${shape} ${format}`);
			await server.run(`DROP STREAM speed_${shape}`);
			continue;
		}
		const costs: Cost[] = [];
		for (const format of formats) costs.push(await measure(`SELECT * FROM speed_${shape} FORMAT ${format}`));
		const seconds = costs.map(({ processor }) => ((processor * 1e6) / rows).toFixed(2).padStart(12));
		const sizes = costs.map(({ bytes }) => (bytes.length / 1e6).toFixed(0).padStart(12));
		console.log(`${shape.padEnd(26)}${seconds.join("")}\n${"  MB".padEnd(26)}${sizes.join("")}`);
		await server.run(`DROP STREAM speed_${shape}`);
	}
} finally {
	await server.stop();
}
