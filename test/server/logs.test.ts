import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Loggers } from "../../src/common/loggers.ts";
import { Configuration } from "../../src/server/config/node.ts";
import { parseXml } from "../../src/server/config/xml.ts";
import { Logs, levelsIn } from "../../src/server/logs.ts";
import { startServer } from "./support.ts";

describe("where messages go", () => {
	const folder = mkdtempSync(join(tmpdir(), "logs-"));
	after(() => rmSync(folder, { recursive: true }));
	const read = (logger: string): Configuration =>
		new Configuration(parseXml(`<clickhouse><logger><console>false</console>${logger}</logger></clickhouse>`, "test.xml"));
	const files = `<log>${folder}/all.log</log><errorlog>${folder}/errors.log</errorlog>`;
	const lines = (name: string): string[] =>
		readFileSync(join(folder, name), "utf8")
			.split("\n")
			.flatMap((line) => /<\w+>.*/.exec(line)?.[0] ?? []);

	it("the general level is that of the file that gets the most", () => {
		assert.equal(levelsIn(read(`<level>warning</level>${files}`)).all, "notice");
		assert.equal(levelsIn(read(`<level>warning</level><errorlog_level>error</errorlog_level>${files}`)).all, "warning");
		assert.equal(levelsIn(read(`<level>debug</level>${files}`)).all, "debug");
		assert.equal(levelsIn(read("<level>error</level>")).all, "error");
	});

	it("each file has a level of its own, and statements change that of the general one", () => {
		const config = read(`<level>warning</level>${files}`);
		const logs = new Logs(config);
		const loggers = new Loggers(levelsIn(config).all);
		loggers.outputs = logs;
		const say = (text: string): void => {
			for (const level of ["error", "information", "debug"] as const) if (loggers.isOn(level, "a")) logs.write(level, "a", text);
		};
		say("first");
		loggers.set("a", "debug");
		say("second");
		loggers.setAll("error");
		say("third");
		logs.setLevels(config);
		loggers.setAll("none");
		say("fourth");
		assert.deepEqual(lines("all.log"), [
			"<Error> a: first",
			"<Error> a: second",
			"<Information> a: second",
			"<Debug> a: second",
			"<Error> a: third",
		]);
		assert.deepEqual(lines("errors.log"), ["<Error> a: first", "<Error> a: second", "<Error> a: third"]);
	});

	it("a stream in system reads the file, and is only there if there is one", async () => {
		const file = join(folder, "own.log");
		new Logs(read(`<log>${file}</log>`)).write("error", "Disks", "all is lost");
		const { http, stop } = await startServer({ "logger.log": file, "logger.errorlog": "" });
		const ask = async (query: string): Promise<string> => {
			const headers = { "X-ClickHouse-User": "proton", "X-ClickHouse-Key": "proton@t+" };
			return (await fetch(`http://127.0.0.1:${http}/`, { method: "POST", body: query, headers })).text();
		};
		assert.equal(await ask("SELECT level, message FROM table(system.proton_log)"), "Error\tDisks: all is lost\n");
		assert.match(await ask("SELECT raw FROM table(system.proton_err_log)"), /UNKNOWN_STREAM/);
		await stop();
	});
});
