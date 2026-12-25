import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { FileWatch } from "../../src/server/config/watch.ts";
import { readServerConfig, Server } from "../../src/server/server.ts";

describe("configuration of a running server", () => {
	let folder: string;
	let server: Server;
	let port: number;

	const usersFile = () => join(folder, "users.xml");
	const writeConfig = (more: string): void => {
		const ports = "<http_port>0</http_port><listen_host>127.0.0.1</listen_host>";
		const places = `<path>${folder}/data</path><users_config>users.xml</users_config>`;
		writeFileSync(join(folder, "config.xml"), `<proton>${ports}${places}<logger><level>error</level></logger>${more}</proton>`);
	};
	const writeUsers = (password: string, more = ""): void => {
		const user = `<owner><password>${password}</password><access_management>1</access_management></owner>${more}`;
		writeFileSync(usersFile(), `<proton><users>${user}</users><profiles><default/></profiles><quotas><default/></quotas></proton>`);
	};
	const ask = async (query: string, password = "first", more = ""): Promise<string> => {
		const answer = await fetch(`http://127.0.0.1:${port}/?user=owner&password=${password}${more}`, { method: "POST", body: query });
		return (await answer.text()).trimEnd();
	};

	before(async () => {
		folder = mkdtempSync(join(tmpdir(), "reload-test-"));
		writeConfig("<macros><shard>1</shard></macros>");
		writeUsers("first");
		const configPath = join(folder, "config.xml");
		server = new Server({ config: readServerConfig(configPath), configPath, ports: { http: 0 } });
		await server.start();
		port = server.ports.http!;
	});
	after(async () => {
		await server.stop();
		rmSync(folder, { recursive: true });
	});

	it("takes macros, levels of the log, limits and hosts from a file that has changed", async () => {
		assert.equal(await ask("SELECT get_macro('shard')"), "1");
		const limits = "<max_concurrent_select_queries>1</max_concurrent_select_queries>";
		const hosts = "<remote_url_allow_hosts><host>localhost</host><host_regexp>.*\\.example\\.com:80</host_regexp></remote_url_allow_hosts>";
		writeConfig(`<macros><shard>2</shard></macros>${limits}${hosts}`);
		assert.equal(await ask("SELECT get_macro('shard')"), "1");
		server.reload();
		assert.equal(await ask("SELECT get_macro('shard')"), "2");
		assert.equal(server.engine.loggers.list()[0]![1], "error");
		const refused = 'URL "http://example.org/x" is not allowed in configuration file, see <remote_url_allow_hosts>';
		assert.ok((await ask("SELECT * FROM url('http://example.org/x', 'CSV', 'a int')")).includes(refused));
		const allowed = (url: string): boolean => server.engine.web!.allows!(url);
		assert.deepEqual(["http://a.example.com/", "https://a.example.com/", "http://localhost:1/"].map(allowed), [true, false, true]);
		const first = ask("SELECT sleep(0.3)");
		await new Promise((done) => setTimeout(done, 100));
		assert.match(await ask("SELECT 1"), /Too many simultaneous select queries. Maximum: 1, current: 1/);
		assert.equal(await ask("SELECT count() > 0 FROM system.processes"), "true");
		assert.equal(await first, "0");
	});

	it("waits for a place if a query says so", async () => {
		writeConfig("<macros><shard>2</shard></macros><max_concurrent_queries>1</max_concurrent_queries>");
		server.reload();
		const first = ask("SELECT sleep(0.3)");
		await new Promise((done) => setTimeout(done, 100));
		assert.match(await ask("SELECT 1"), /Too many simultaneous queries. Maximum: 1\. \(TOO_MANY_SIMULTANEOUS_QUERIES\)/);
		assert.equal(await ask("SELECT 1", "first", "&queue_max_wait_ms=5000"), "1");
		assert.equal(await first, "0");
	});

	it("knows new users and passwords, and leaves users made with statements alone", async () => {
		assert.equal(await ask("CREATE USER guest IDENTIFIED BY 'x'"), "");
		writeUsers("second", "<other><password>y</password></other>");
		server.reloadUsers();
		assert.match(await ask("SELECT 1"), /AUTHENTICATION_FAILED/);
		assert.equal(await ask("SELECT count() FROM system.users WHERE name IN ('guest', 'other', 'owner')", "second"), "3");
	});

	it("keeps what it had if there is a mistake in a file", async () => {
		writeConfig("<macros><shard>3</shard></macros><max_threads>2</max_threads>");
		const message = /^A setting 'max_threads' appeared at top level in config .*config\.xml\. But it is user-level setting/;
		assert.throws(() => server.reload(), { codeName: "UNKNOWN_ELEMENT_IN_CONFIG", message });
		assert.equal(await ask("SELECT get_macro('shard')", "second"), "2");
		writeFileSync(usersFile(), "<proton><users>");
		assert.throws(() => server.reloadUsers());
		assert.equal(await ask("SELECT 1", "second"), "1");
	});

	it("sees that a file is another one", () => {
		mock.timers.enable({ apis: ["setInterval"] });
		let changes = 0;
		const watch = new FileWatch(
			() => [usersFile()],
			() => changes++,
		);
		mock.timers.tick(2000);
		assert.equal(changes, 0);
		writeUsers("another");
		mock.timers.tick(6000);
		assert.equal(changes, 1);
		watch.stop();
		mock.timers.reset();
	});
});
