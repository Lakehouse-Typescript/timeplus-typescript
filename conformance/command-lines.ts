/**
 * Runs command lines with the client of a real Proton and with that of this project, and with `psql`, and compares what they write and
 * their exit codes: `node conformance/command-lines.ts --folder=/tmp/pair [--cases=client,inserts,psql,tls] [--only=text] [--show]`.
 * The other options are in `server-pair.ts`. Compared are the real client at both servers, and both clients at the real server.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { selfSigned } from "../test/server/certificate.ts";
import { commandLines } from "./command-line-cases.ts";
import { Comparison, pairOptions, type ServerPair, startPair, withoutChance } from "./server-pair.ts";
import type { ServerProcess } from "./server-process.ts";

const { values: options } = parseArgs({
	options: { ...pairOptions, cases: { type: "string", default: "client,inserts,psql,tls" }, show: { type: "boolean", default: false } },
});

const folder = resolve(options.folder);
const oursAlone = options.program ? [resolve(options.program)] : ["--experimental-strip-types", join(import.meta.dirname, "../src/cli.ts")];
const programs = { real: options.proton, ours: [process.execPath, "--no-warnings", ...oursAlone].join(" ") } as const;

/** What the cases use: `client` with the port of the server, `proton` without it, and `psql`. */
function prelude(program: string, server: ServerProcess): string {
	const port = Number(new URL(server.url).port);
	return `
		client() { ${program} client --port ${port + 1} "$@"; }
		proton() { ${program} "$@"; }
		psql() { command psql -X -h 127.0.0.1 -p ${port + 4} -U proton "$@" default; }
		interrupted() { timeout -s INT 2 ${program} client --port ${port + 1} "$@"; }
		web=${port}; native=${port + 1}; postgres=${port + 4}; certificates=${folder}
	`;
}

/** Runs all command lines of a group one after the other in a folder of their own. */
function runAll(lines: readonly string[], program: string, server: ServerProcess): string[] {
	const place = join(folder, "work");
	rmSync(place, { recursive: true, force: true });
	mkdirSync(join(place, ".proton-client"), { recursive: true });
	writeFileSync(join(place, ".proton-client/config.xml"), "<config><user>proton</user><password>proton@t+</password></config>");
	writeFileSync(join(place, "a.tsv"), "1\tx\n2\ty\n");
	const env = { PATH: process.env.PATH, HOME: place, TZ: "UTC", PGPASSWORD: "proton@t+" };
	const start = prelude(program, server);
	return lines.map((line) => {
		const { stdout, stderr, status } = spawnSync("bash", ["-c", `${start}\n${line}`], { cwd: place, env, timeout: 60_000, input: "" });
		const text = `${stdout.toString("latin1")}\n--- errors\n${stderr.toString("latin1")}\n--- exit code ${status}`;
		return withoutChance(text, server)
			.replaceAll(place, "‹work›")
			.replace(/\b\d+\.\d{3}( ms)?\b|(?<=elapsed )[\d.]+/g, "‹time›");
	});
}

/** Certificates for servers that speak TLS, and configurations of clients that trust them or do not. */
function prepareTls(): Record<string, string> {
	const { key, certificate } = selfSigned("localhost");
	writeFileSync(join(folder, "server.key"), key);
	writeFileSync(join(folder, "server.crt"), certificate);
	const configuration = (handler: string, more = "") => `<config><user>proton</user><password>proton@t+</password><openSSL><client>${more}
		<invalidCertificateHandler><name>${handler}CertificateHandler</name></invalidCertificateHandler></client></openSSL></config>`;
	writeFileSync(join(folder, "accept.xml"), configuration("Accept", "<verificationMode>relaxed</verificationMode>"));
	writeFileSync(join(folder, "reject.xml"), configuration("Reject", "<verificationMode>relaxed</verificationMode>"));
	writeFileSync(join(folder, "none.xml"), configuration("Reject", "<verificationMode>none</verificationMode>"));
	const known = `<verificationMode>relaxed</verificationMode><caConfig>${folder}/server.crt</caConfig>`;
	writeFileSync(join(folder, "known.xml"), configuration("Reject", known));
	return {
		"node.tcp.is_tls_port": "true",
		"openSSL.server.certificateFile": join(folder, "server.crt"),
		"openSSL.server.privateKeyFile": join(folder, "server.key"),
		"openSSL.server.verificationMode": "none",
		// The usual one is not there, and then Proton does not listen.
		"openSSL.server.dhParamsFile": "",
	};
}

const comparison = new Comparison();

function compareGroup(group: string, { real, ours }: ServerPair): void {
	const lines = commandLines[group]!.filter((line) => line.includes(options.only));
	const expected = runAll(lines, programs.real, real);
	const compare = (who: string, answers: readonly string[]): void =>
		lines.forEach((line, i) => void comparison.add(`${group}, ${who}: ${line}`, expected[i]!, answers[i]!));
	if (options.show) lines.forEach((line, i) => void console.log(`--- ${line}\n${expected[i]}`));
	compare("our server", runAll(lines, programs.real, ours));
	if (group !== "psql") compare("our client", runAll(lines, programs.ours, real));
}

mkdirSync(folder, { recursive: true });
const groups = options.cases.split(",");
for (const isTls of [false, true]) {
	const wanted = groups.filter((group) => (group === "tls") === isTls);
	if (wanted.length === 0) continue;
	const pair = await startPair(options, isTls ? prepareTls() : {});
	try {
		for (const group of wanted) compareGroup(group, pair);
	} finally {
		await pair.stop();
	}
}
comparison.finish();
