/**
 * Compares what settings change with a real Proton: rows, types, plans and errors. It makes objects whose names begin with `settings_`
 * there and drops them again. The port has to be the one with the types of Proton:
 * `PROTON_URL=http://localhost:3218 node conformance/settings.ts [names of groups…]`
 */
import { NativeRemotes } from "../src/client/remotes.ts";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { patientFetch } from "../src/connectors/patient-fetch.ts";
import { Session } from "../src/interpreter/context.ts";
import { engineWithUsers, runInSession } from "./local.ts";
import { reference } from "./reference.ts";
import { groups } from "./settings-cases.ts";

const format = "TabSeparatedWithNamesAndTypes";
const longest = 1500;

const engine = engineWithUsers({ remotes: new NativeRemotes(), web: { fetch: patientFetch, streamsBodies: true } });
const session = new Session(engine, "proton");
engine.access!.enter(session);
// Statements over HTTP that name no session have none.
session.isPassing = true;

async function local(sql: string, settings: Record<string, string>): Promise<string> {
	try {
		return decodeUtf8(bytesToString(await runInSession(session, encodeUtf8(sql), format, settings)));
	} catch (error) {
		return decodeUtf8(toDbError(error).display());
	}
}

/** Without the version, and without ids that are others each time. */
const plain = (text: string): string =>
	text
		.trim()
		.replace(/ \(version [^)]*\)/g, "")
		.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<uuid>")
		.replace(/_subquery\d+/g, "_subquery")
		.slice(0, longest);

const wanted = process.argv.slice(2);
for (const { name, cases } of groups) {
	if (wanted.length > 0 && !wanted.includes(name)) continue;
	const lines = cases.split("\n").filter((line) => line !== "");
	let same = 0;
	for (const line of lines) {
		const [before = "", ...after] = line.split("|");
		const settings = { max_execution_time: "8", ...Object.fromEntries(new URLSearchParams(before.trim())) };
		const sql = after.join("|").trim();
		const [ours, theirs] = [plain(await local(sql, settings)), plain((await reference(sql, format, settings)).text)];
		if (ours === theirs) same++;
		else console.log(`${line}\n--- here\n${ours}\n--- Proton\n${theirs}\n`);
	}
	console.log(`${name}: ${same} of ${lines.length} are the same`);
}
process.exit(0);
