import assert from "node:assert/strict";
import { test } from "node:test";
import { stringToBytes } from "../../src/common/bstr.ts";
import type { Host } from "../../src/connectors/host.ts";
import { roleCredentials } from "../../src/connectors/s3/credentials.ts";
import { hashBody, signHeaders } from "../../src/connectors/s3/signature.ts";
import { Configuration } from "../../src/server/config/node.ts";
import { parseXml } from "../../src/server/config/xml.ts";
import { pythonRequirements } from "../../src/server/python-requirements.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import type { PythonPackages } from "../../src/udf/python/packages.ts";
import { TestClient } from "../system/support.ts";
import { FakeIceberg } from "./fake-iceberg.ts";
import { FakeS3 } from "./fake-s3.ts";

const own = { accessKey: "k", secretKey: "s" };
const role = "arn:aws:iam::123456789012:role/reader";

/** The service that gives the keys of roles, and a server of S3 that takes only the last ones that were given. */
class Cloud {
	readonly s3 = new FakeS3();
	readonly catalog = new FakeIceberg(this.s3);
	/** What the service was asked for. */
	readonly asked: string[] = [];
	/** So many seconds the keys count. */
	lifetime = 3600;
	isAllowed = true;

	readonly fetch: typeof fetch = async (address, init = {}) => {
		const url = new URL(String(address));
		if (url.host.startsWith("sts.")) return this.#giveKeys(url, init);
		if (url.host.startsWith("s3.")) {
			const headers = new Headers(init.headers);
			const user = /Credential=(\w+)/.exec(headers.get("authorization") ?? "")?.[1] ?? "nobody";
			const count = this.asked.length;
			if (user !== `role${count}` || headers.get("x-amz-security-token") !== `token${count}`) {
				return new Response(`<Error><Code>AccessDenied</Code><Message>${user} may not</Message></Error>`, { status: 403 });
			}
		}
		return this.catalog.fetch(address, init);
	};

	async #giveKeys(url: URL, { headers, body }: RequestInit): Promise<Response> {
		const [given, text] = [new Headers(headers), String(body)];
		const { RoleArn: name, RoleSessionName: session, ...others } = Object.fromEntries(new URLSearchParams(text));
		assert.deepEqual(others, { Action: "AssumeRole", Version: "2011-06-15" });
		const date = given.get("x-amz-date")!;
		const time = Date.parse(date.replace(/(....)(..)(..T..)(..)(..Z)/, "$1-$2-$3:$4:$5"));
		const region = /\/([^/]*)\/sts\/aws4_request/.exec(given.get("authorization")!)![1]!;
		const request = { method: "POST", host: url.host, path: "/", query: [] };
		const type: [string, string] = ["content-type", given.get("content-type")!];
		const signed = signHeaders(request, [type], await hashBody(stringToBytes(text)), own, { region, service: "sts" }, time);
		assert.equal(given.get("authorization"), Object.fromEntries(signed).authorization);
		this.asked.push(`${url.host} ${region} ${name} ${session}`);
		if (!this.isAllowed) {
			return new Response("<ErrorResponse><Error><Message>k may not be the reader</Message></Error></ErrorResponse>", { status: 403 });
		}
		const count = this.asked.length;
		const end = new Date(Date.now() + this.lifetime * 1000).toISOString();
		const keys = { AccessKeyId: `role${count}`, SecretAccessKey: "x", SessionToken: `token${count}`, Expiration: end };
		const inside = Object.entries(keys).map(([element, value]) => `<${element}>${value}</${element}>`);
		return new Response(
			`<AssumeRoleResponse><AssumeRoleResult><Credentials>${inside.join("")}</Credentials></AssumeRoleResult></AssumeRoleResponse>`,
		);
	}
}

const hostWith = (environment: Record<string, string>): Host =>
	({ environment, files: new MemoryFiles(), fullPath: (path: string) => path }) as unknown as Host;

const start = (cloud: Cloud, environment: Record<string, string> = {}) =>
	new TestClient({ web: { fetch: cloud.fetch, streamsBodies: false }, host: hostWith(environment) });

const keys = "access_key_id = 'k', secret_access_key = 's'";

test("a table in S3 takes on a role, and all queries share its keys", async () => {
	const cloud = new Cloud();
	cloud.s3.put("a.csv", "1\n2\n");
	const client = start(cloud);
	const place = "type = 's3', endpoint = 'http://s3.test', bucket = 'bucket', read_from = 'a.csv'";
	const more = `${keys}, role_arn = '${role}'`;
	assert.equal(await client.run(`CREATE EXTERNAL TABLE t (a int) SETTINGS ${place}, ${more}`), "");
	assert.equal(await client.run("SELECT sum(a) FROM t"), "3");
	assert.equal(await client.run(`CREATE EXTERNAL TABLE u (a int) SETTINGS ${place}, ${more}`, "SELECT sum(a) FROM u"), "3");
	assert.deepEqual(cloud.asked, [`sts.amazonaws.com us-east-1 ${role} ProtonSession`]);

	const other = `${more}, role_session_name = 'me', region = 'eu-west-1'`;
	assert.equal(await client.run(`CREATE EXTERNAL TABLE v (a int) SETTINGS ${place}, ${other}`, "SELECT sum(a) FROM v"), "3");
	assert.equal(cloud.asked[1], `sts.eu-west-1.amazonaws.com eu-west-1 ${role} me`);
});

test("without keys in the query, those of the environment take on the role", async () => {
	const cloud = new Cloud();
	cloud.s3.put("a.csv", "1\n");
	const client = start(cloud, {
		AWS_ACCESS_KEY_ID: "k",
		AWS_SECRET_ACCESS_KEY: "s",
		AWS_ENDPOINT_URL_STS: "http://sts.test:9000",
	});
	const settings = `type = 's3', endpoint = 'http://s3.test', bucket = 'bucket', read_from = 'a.csv', role_arn = '${role}'`;
	assert.equal(await client.run(`CREATE EXTERNAL TABLE t (a int) SETTINGS ${settings}`, "SELECT a FROM t"), "1");
	assert.deepEqual(cloud.asked, [`sts.test:9000 us-east-1 ${role} ProtonSession`]);
});

test("disks, databases of Iceberg and the list of packages take on a role", async () => {
	const cloud = new Cloud();
	const client = start(cloud);
	const disk = `type = s3, endpoint = 'http://s3.eu-west-1.amazonaws.com/bucket/d/', ${keys}, role_arn = '${role}', role_session_name = 'disk'`;
	assert.equal(await client.run(`CREATE DISK far disk(${disk.replaceAll(" = ", "=")})`), "");
	const table = "CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a SETTINGS disk = 'far'";
	assert.equal(await client.run(table, "INSERT INTO t (a) VALUES (1), (2)", "SELECT sum(a) FROM t"), "3");
	assert.deepEqual(cloud.asked, [`sts.eu-west-1.amazonaws.com eu-west-1 ${role} disk`]);

	const iceberg = "warehouse = 's3://bucket/w', storage_endpoint = 'http://s3.test/bucket', credential = 'k:s'";
	const signing = "rest_catalog_sigv4_enabled = true, rest_catalog_signing_region = 'us-west-2', rest_catalog_signing_name = 'glue'";
	const settings = `${iceberg}, ${signing}, role_arn = '${role}', role_session_name = 'ice'`;
	assert.equal(await client.run(`CREATE DATABASE ice ENGINE = Iceberg('http://catalog.test/') SETTINGS ${settings}`), "");
	assert.match(cloud.catalog.asked[0]!, /Credential=role2\/\d{8}\/us-west-2\/glue\//);
	assert.equal(await client.run("CREATE STREAM ice.t (a int32)", "INSERT INTO ice.t VALUES (5)", "SELECT a FROM ice.t"), "5");
	const catalogRole = `sts.us-west-2.amazonaws.com us-west-2 ${role} ice`;
	assert.deepEqual(cloud.asked.slice(1), [catalogRole, `sts.amazonaws.com us-east-1 ${role} ice`]);

	const values = `<url>http://s3.test/bucket/list.txt</url><access_key_id>k</access_key_id><secret_access_key>s</secret_access_key>
		<role_arn>${role}</role_arn><role_session_name>list</role_session_name>`;
	const config = parseXml(`<proton><python_requirements>${values}</python_requirements></proton>`, "config.xml");
	cloud.s3.put("list.txt", "# nothing\n");
	const requirements = pythonRequirements(new Configuration(config), client.engine)!;
	assert.equal(await requirements.follow({ folder: "/nowhere" } as PythonPackages, 1), true);
	assert.equal(cloud.asked[3], `sts.amazonaws.com us-east-1 ${role} list`);
});

test("keys of a role are renewed before they end, and asked for again after a refusal", async (context) => {
	context.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
	const cloud = new Cloud();
	const messages: string[] = [];
	const options = { fetch: cloud.fetch, host: undefined, log: (message: string) => messages.push(message) };
	const ask = roleCredentials(own, { name: role }, options);
	const keyAfter = async (seconds: number): Promise<string | undefined> => {
		context.mock.timers.tick(seconds * 1000);
		return (await ask())?.accessKey;
	};
	assert.deepEqual([await keyAfter(0), await keyAfter(3479), await keyAfter(1)], ["role1", "role1", "role2"]);
	const early = roleCredentials(own, { name: role, session: "early" }, { ...options, window: 600 });
	assert.equal((await early())?.accessKey, "role3");
	context.mock.timers.tick(3000_000);
	assert.equal((await early())?.accessKey, "role4");

	cloud.isAllowed = false;
	assert.deepEqual([await keyAfter(480), await keyAfter(4)], [undefined, undefined]);
	assert.deepEqual(messages, ["Failed to get credentials using AssumeRole. Error: k may not be the reader"]);
	cloud.isAllowed = true;
	assert.equal(await keyAfter(1), "role6");
	assert.equal(await roleCredentials(async () => undefined, { name: role }, options)(), undefined);
	assert.equal(messages.at(-1), `There are no keys to take on the role ${role} with`);
});
