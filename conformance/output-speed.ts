/**
 * What results over HTTP cost: seconds of processor time of the server for a million rows, by format. `Null` is the query without an
 * output, so the difference to it is the work of the format and of the protocol.
 *
 * node conformance/output-speed.ts --folder=/tmp/speed [--program=…] [--port=27400] [--rows=1000000] [--formats=TSV,Native] [--shapes=mixed]
 *
 * With the program of a real Proton the numbers are those of Proton. Its times are of all threads together.
 */

import { readFileSync } from "node:fs";
import { request } from "node:http";
import { parseArgs } from "node:util";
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

/** Reads the whole answer and gives its size. */
function read(sql: string): Promise<number> {
	return new Promise((done, failed) => {
		const headers = { authorization: `Basic ${btoa("proton:proton@t+")}` };
		const asked = request(`${server.url}/?query_mode=table`, { method: "POST", headers, agent: false }, (response) => {
			let size = 0;
			response.on("data", (bytes: Buffer) => {
				size += bytes.length;
			});
			response.on("end", () => (response.statusCode === 200 ? done(size) : failed(new Error(`Status ${response.statusCode} <- ${sql}`))));
			response.on("error", failed);
		});
		asked.on("error", failed);
		asked.end(sql);
	});
}

const rows = Number(options.rows);
const formats = ["Null", ...options.formats!.split(",")];
await server.start();
try {
	console.log(["seconds per million rows".padEnd(26), ...formats.map((format) => format.padStart(12))].join(""));
	for (const [shape, columns] of Object.entries(shapes)) {
		if (options.shapes !== "" && !options.shapes!.split(",").includes(shape)) continue;
		await server.run(`DROP STREAM IF EXISTS speed_${shape}`);
		await server.run(`CREATE STREAM speed_${shape} ENGINE = Memory AS SELECT ${columns} FROM numbers(${rows})`);
		const seconds: string[] = [];
		const sizes: string[] = [];
		for (const format of formats) {
			const query = `SELECT * FROM speed_${shape} FORMAT ${format}`;
			// The first time a program compiles what it needs.
			let size = await read(query);
			let least = Number.POSITIVE_INFINITY;
			for (let i = 0; i < Number(options.tries); i++) {
				const before = used();
				size = await read(query);
				least = Math.min(least, used() - before);
			}
			seconds.push(((least * 1e6) / rows).toFixed(2).padStart(12));
			sizes.push((size / 1e6).toFixed(0).padStart(12));
		}
		console.log(`${shape.padEnd(26)}${seconds.join("")}\n${"  MB".padEnd(26)}${sizes.join("")}`);
		await server.run(`DROP STREAM speed_${shape}`);
	}
} finally {
	await server.stop();
}
