/**
 * Compares what users may do, and what statements about users, roles, quotas, policies and profiles answer, with a real Proton. It makes
 * users and changes rights there, so the server should be one that nobody else needs:
 * `PROTON_URL=http://localhost:9818 node conformance/access.ts [regex for the names of the scenarios]`
 */
import { encodeUtf8 } from "../src/common/bstr.ts";
import { DbError } from "../src/common/errors.ts";
import type { LocalEngine } from "../src/engine.ts";
import type { ClientInfo, Session } from "../src/interpreter/context.ts";
import { cleanup, everything, type Scenario, scenarios, setup } from "./access-cases.ts";
import { engineWithUsers, runInSession } from "./local.ts";

const url = process.env.PROTON_URL;
if (!url) throw new Error("PROTON_URL has to name a server where users may be made");
const passwords: Readonly<Record<string, string>> = { proton: "proton@t+" };

interface Step {
	readonly user: string;
	/** Name of the session if it lasts. */
	readonly session: string | undefined;
	readonly settings: Readonly<Record<string, string>>;
	readonly sql: string;
}

function parseSteps(text: string): Step[] {
	return text.split("\n").flatMap((line): Step[] => {
		const found = /^(\w+)(?:@(\w+))?(?:\?(\S+))?: (.*)$/.exec(line);
		if (!found && line.trim() !== "") throw new Error(`What is ${line}?`);
		return found
			? [{ user: found[1]!, session: found[2], settings: Object.fromEntries(new URLSearchParams(found[3])), sql: found[4]! }]
			: [];
	});
}

type Runner = (step: Step) => Promise<string>;

/** Sessions on the server get names that no earlier run has used. */
function remoteRunner(run: string): Runner {
	return async ({ user, session, settings, sql }) => {
		const query = new URLSearchParams({ user, password: passwords[user] ?? "", ...settings });
		if (session) query.set("session_id", `acl-${run}-${user}-${session}`);
		const response = await fetch(`${url}/?${query}`, { method: "POST", body: sql });
		return (await response.text()).replace(/ \(version [^\n]*\)$/m, "");
	};
}

function localRunner(engine: LocalEngine): Runner {
	const sessions = new Map<string, Session>();
	return async ({ user, session: name, settings: { quota_key: quotaKey, ...settings }, sql }) => {
		const key = name && `${user}@${name}`;
		const client: ClientInfo = { interface: "http", httpMethod: "post", address: "127.0.0.1", ...(quotaKey && { quotaKey }) };
		try {
			let session = key === undefined ? undefined : sessions.get(key);
			if (!session) {
				session = await engine.access!.logIn(engine, user, { kind: "password", password: passwords[user] ?? "" }, client);
				session.isPassing = key === undefined;
				if (key) sessions.set(key, session);
			}
			return new TextDecoder().decode(await runInSession(session, encodeUtf8(sql), "TabSeparated", settings));
		} catch (error) {
			if (!(error instanceof DbError)) throw error;
			return `${error.display()}\n`;
		}
	};
}

/** Lets go of what is different each time: ids, and how long things took. */
const comparable = (text: string): string =>
	text
		.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<uuid>")
		.trimEnd()
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n");

/** The answer, unless it takes too long. */
async function answerOf(runner: Runner, step: Step): Promise<string> {
	const timer = new Promise<string>((resolve) => setTimeout(resolve, 10_000, "no answer").unref());
	return comparable(await Promise.race([runner(step).catch((error: Error) => `${error.stack}`), timer]));
}

let [same, different] = [0, 0];

async function compare(step: Step, there: Runner, here: Runner): Promise<void> {
	const [theirs, ours] = [await answerOf(there, step), await answerOf(here, step)];
	if (ours === theirs) {
		same++;
		return;
	}
	different++;
	console.log(`${step.user}${step.session ? `@${step.session}` : ""}: ${step.sql}`);
	const lines = Number(process.env.LINES ?? 8);
	const [left, right] = [ours.split("\n"), theirs.split("\n")];
	for (const line of left.filter((line) => !right.includes(line)).slice(0, lines)) console.log(`  - ${line.slice(0, 400)}`);
	for (const line of right.filter((line) => !left.includes(line)).slice(0, lines)) console.log(`  + ${line.slice(0, 400)}`);
}

async function runScenario({ name, steps, triesAll }: Scenario, run: string): Promise<void> {
	console.log(`# ${name}`);
	const engine = engineWithUsers();
	const [there, here] = [remoteRunner(run), localRunner(engine)];
	const prepare = async (text: string): Promise<void> => {
		for (const step of parseSteps(text)) {
			const answer = await there(step);
			if (answer.startsWith("Code:")) throw new Error(`${step.sql}: ${answer}`);
		}
	};
	await prepare(cleanup);
	try {
		await prepare(setup);
		for (const step of parseSteps(setup)) await here(step);
		for (const step of parseSteps(steps)) await compare(step, there, here);
		if (triesAll) {
			const tries = everything.trim().split("\n");
			for (const sql of tries) await compare({ user: triesAll, session: undefined, settings: {}, sql }, there, here);
		}
	} finally {
		await prepare(cleanup);
		await engine.stop();
	}
}

const only = new RegExp(process.argv[2] ?? "");
for (const scenario of scenarios) if (only.test(scenario.name)) await runScenario(scenario, `${process.pid}-${scenario.name}`);
console.log(`${same} answers are the same, ${different} are different`);
process.exit(0);
