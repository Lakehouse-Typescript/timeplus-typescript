/**
 * Runs scripts of statements here and on a server, statement by statement, and shows where the answers differ:
 * `node conformance/scripts.ts [--all] [--messages] [--disk=folder] [--scripts=folder] file.sql …`. Statements end with a semicolon at the end of
 * a line. A comment `-- any order` before one sorts the lines of its answer, and `-- only here` or `-- only there` skips the other side. With
 * `--messages` the texts of errors have to be the same, too. `{user_files}` is the folder with the files of the users, for the server from
 * PROTON_USER_FILES, and `{disks}` the folder where disks may be made, from PROTON_DISKS. `{side}` stands for another word on each side, for
 * names in places that both can reach.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeRemotes } from "../src/client/remotes.ts";
import { clientFormatServices } from "../src/client/schema-files.ts";
import { bytesToString, encodeUtf8 } from "../src/common/bstr.ts";
import { NodeHost } from "../src/connectors/node-host.ts";
import { LocalEngine } from "../src/engine.ts";
import { Session } from "../src/interpreter/context.ts";
import { DiskFiles } from "../src/storage/disk-files.ts";
import { NodeScripts } from "../src/storage/node-scripts.ts";
import { reference } from "./reference.ts";
import { runScript } from "./sql-script.ts";

const args = process.argv.slice(2);
const showsAll = args.includes("--all");
const comparesMessages = args.includes("--messages");
const disk = args.find((arg) => arg.startsWith("--disk="))?.slice(7);
const scripts = args.find((arg) => arg.startsWith("--scripts="))?.slice(10);

function indent(text: string): string {
	const lines = text.trimEnd().split("\n");
	const shown = lines.length > 40 ? [...lines.slice(0, 40), `… ${lines.length - 40} more`] : lines;
	return shown.map((line) => `    ${line.slice(0, 300)}`).join("\n");
}

/** The text of an error, without its code and the version of the server. */
const messageOf = (text: string): string =>
	text
		.replace(/^(Code:? \d+\. )*(DB::Exception: )?/, "")
		.replace(/\s*\(version [\d.]*\)\s*$/, "")
		.replace(/\. \(\w+\)\s*$/, "")
		.replace(/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g, "(uuid)")
		.trimEnd();

/** The lines that are not the same, with their numbers. */
function difference(ours: string, theirs: string): string {
	const [a, b] = [ours.split("\n"), theirs.split("\n")];
	const wrong: string[] = [];
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] === b[i]) continue;
		wrong.push(`${i + 1} here:  ${a[i] ?? "(nothing)"}`, `${i + 1} there: ${b[i] ?? "(nothing)"}`);
	}
	return wrong.slice(0, 16).join("\n");
}

for (const file of args.filter((arg) => !arg.startsWith("--"))) {
	const disks = `${mkdtempSync(join(tmpdir(), "disks-"))}/`;
	const theirDisks = process.env.PROTON_DISKS ?? "";
	const engine = new LocalEngine({
		disks: { open: (path) => new DiskFiles(path), customFolder: disks },
		web: { fetch, streamsBodies: true },
		host: new NodeHost(),
		remotes: new NativeRemotes(),
		...(disk && { files: new DiskFiles(disk) }),
		...(scripts && { scripts: new NodeScripts(scripts) }),
	});
	await engine.start();
	const session = new Session(engine, "default");
	const id = `scripts-${process.pid}-${file}`;
	let same = 0;
	let different = 0;
	for (const statement of readFileSync(file, "utf8").split(/;[ \t]*(?:\n|$)/)) {
		const text = statement.trim();
		if (!text) continue;
		const parts: string[] = [];
		let ours = "(not run)";
		let code = 0;
		if (!text.includes("-- only there")) {
			const own = text.replaceAll("{user_files}", engine.userFiles.folder).replaceAll("{disks}", disks).replaceAll("{side}", "side_here");
			const failure = await runScript(`${encodeUtf8(own)}\n;`, session, {
				services: clientFormatServices("."),
				write: (bytes) => parts.push(bytesToString(bytes)),
			});
			code = failure?.code ?? 0;
			ours = (failure ? `Code ${code}. ${failure.message}` : parts.join("")).replaceAll(disks, "{disks}").replaceAll("side_here", "{side}");
		}
		let theirs = ours;
		let theirCode = code;
		if (!text.includes("-- only here")) {
			const other = text
				.replaceAll("{user_files}", process.env.PROTON_USER_FILES ?? "")
				.replaceAll("{disks}", theirDisks)
				.replaceAll("{side}", "side_there");
			const answer = await reference(other, "TabSeparated", { session_id: id, session_timeout: "600" });
			theirs = bytesToString(answer.bytes).replaceAll("side_there", "{side}");
			if (theirDisks) theirs = theirs.replaceAll(theirDisks, "{disks}");
			theirCode = answer.code;
		}
		if (text.includes("-- any order")) [ours, theirs] = [ours, theirs].map((all) => all.split("\n").sort().join("\n")) as [string, string];
		const isSameError = code === theirCode && (!comparesMessages || messageOf(ours) === messageOf(theirs));
		const isSame = text.includes("-- only") || (code || theirCode ? isSameError : ours === theirs);
		if (isSame) same++;
		else different++;
		if (isSame && !showsAll) continue;
		console.log(`${isSame ? "same" : "DIFFERENT"}: ${text}`);
		if (isSame || code || theirCode) console.log(`  here:\n${indent(ours)}${isSame ? "" : `\n  there:\n${indent(theirs)}`}`);
		else console.log(indent(difference(ours, theirs)));
	}
	console.log(`${file}: ${same} the same, ${different} different`);
	await engine.stop();
	rmSync(disks, { recursive: true });
}
