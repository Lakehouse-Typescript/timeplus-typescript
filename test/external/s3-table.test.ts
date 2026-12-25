import assert from "node:assert/strict";
import { test } from "node:test";
import { stringToBytes } from "../../src/common/bstr.ts";
import { awsCredentials, googleAuthorization } from "../../src/connectors/s3/credentials.ts";
import { keyAt } from "../../src/storage/external/s3/sink.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { TestClient } from "../system/support.ts";
import { FakeS3 } from "./fake-s3.ts";

const place = "type = 's3', endpoint = 'http://s3.test', bucket = 'bucket', access_key_id = 'k', secret_access_key = 's'";
const clientOf = (server: FakeS3): TestClient => new TestClient({ web: { fetch: server.fetch } });

test("reads the files that a pattern and the conditions leave", async () => {
	const server = new FakeS3();
	server.pageSize = 2;
	const files = { "d/1.csv": "1,a\n2,b\n", "d/2.csv": "3,c\n", "d/3.csv": "4,d\n", "d/e/4.csv": "5,e\n", "d/5.txt": "x" };
	for (const [key, text] of Object.entries(files)) server.put(key, text);
	const client = clientOf(server);
	assert.equal(await client.run(`CREATE EXTERNAL TABLE t (a int, b string) SETTINGS ${place}, read_from = 'd/*.csv'`), "");
	assert.equal(
		await client.run("SELECT a, b, _path, _file FROM t WHERE a > 1 ORDER BY a"),
		"2\tb\tbucket/d/1.csv\t1.csv\n3\tc\tbucket/d/2.csv\t2.csv\n4\td\tbucket/d/3.csv\t3.csv",
	);
	assert.equal(await client.run("SELECT count() FROM t"), "4");
	server.asked.length = 0;
	assert.equal(await client.run("SELECT a FROM t WHERE _file = '3.csv'"), "4");
	assert.deepEqual(server.asked, ["GET d/", "GET d/", "GET d/3.csv", "GET d/"]);
	assert.match(await client.run("INSERT INTO t VALUES (1, 'x')"), /S3 external stream without the write_to setting is read-only/);
	const missing = "Failed to get object info: No response body.. HTTP response code: 404. (S3_ERROR)";
	const one = `CREATE EXTERNAL TABLE one (a int, b string) SETTINGS ${place}, read_from = 'nix.csv'`;
	assert.equal(await client.run(one, "SELECT * FROM one"), `Code: 499. DB::Exception: ${missing}`);
});

test("says what is wrong with the settings", async () => {
	const client = clientOf(new FakeS3());
	const cases: Readonly<Record<string, RegExp>> = {
		"read_from = 'a.csv'": /bucket cannot be empty/,
		"bucket = 'bucket', read_from = 'a.csv'": /region cannot be empty when endpoint is not provided/,
		[place]: /select_key and insert_key cannot be empty at the same time/,
		[`${place}, read_from = 'a'`]: /Cannot detect data format from select_key \(\) nor insert_key \(\)/,
		[`${place}, read_from = 'a.csv', write_to = 'a.tsv'`]:
			/The data formats detected from select_key \(CSV\) and insert_key \(TSV\) do not match/,
		[`${place.replace("'bucket'", "'other'")}, read_from = 'a.csv'`]: /Bucket other does not exist/,
	};
	for (const [settings, expected] of Object.entries(cases)) {
		const type = settings.startsWith("type") ? "" : "type = 's3', ";
		assert.match(await client.run(`CREATE EXTERNAL TABLE t (a int) SETTINGS ${type}${settings}`), expected);
	}
});

test("writes files that are named after the time", async () => {
	assert.equal(keyAt("a/b.csv.gz", Date.UTC(2025, 0, 2, 3, 4, 5, 678)), "a/b.20250102030405678.csv.gz");
	assert.equal(keyAt("a", 0), "a.19700101000000000");
	const server = new FakeS3();
	const client = clientOf(server);
	const settings = `${place}, write_to = 'w/{_partition_id}.csv'`;
	assert.equal(await client.run(`CREATE EXTERNAL TABLE t (a int, b string) PARTITION BY a % 2 SETTINGS ${settings}`), "");
	assert.equal(await client.run("INSERT INTO t VALUES (1, 'x'), (2, 'y'), (3, 'z')"), "");
	assert.deepEqual(server.texts, ['w/0.T.csv: 2,"y"\n', 'w/1.T.csv: 1,"x"\n3,"z"\n']);
	assert.equal(await client.run("SELECT sum(a) FROM t"), "6");
	await client.run(`CREATE EXTERNAL TABLE names (a int, b string) PARTITION BY b SETTINGS ${settings}`);
	const illegal = /Illegal character '\\x2a' in partition id starting with 'w\/a'/;
	assert.match(await client.run("INSERT INTO names VALUES (5, 'a*')"), illegal);
	assert.equal(server.objects.size, 2);

	await client.run(`CREATE EXTERNAL TABLE small (a int) SETTINGS ${place}, write_to = 's/x.csv', s3_min_upload_file_size = 1`);
	await client.run("INSERT INTO small SELECT number FROM numbers(3) SETTINGS max_block_size = 1");
	assert.deepEqual(server.texts.slice(0, 3), ["s/x.T.csv: 0\n", "s/x.T.csv: 1\n", "s/x.T.csv: 2\n"]);
	server.failures = 2;
	assert.equal(await client.run("INSERT INTO small VALUES (7)", "SELECT sum(a) FROM small"), "10");
});

test("tries again as often as the settings say", async () => {
	const server = new FakeS3();
	const client = clientOf(server);
	server.put("a.csv", "1\n2\n");
	await client.run(`CREATE EXTERNAL TABLE a (a int) SETTINGS ${place}, read_from = 'a.csv', write_to = 'w.csv'`);
	const read = (settings: string): Promise<string> => {
		server.asked.length = 0;
		server.errors.set("GET a.csv", { code: "InternalError", times: 2 });
		return client.run(`SELECT sum(a) FROM a SETTINGS s3_max_aws_request_failure_retries = 0, ${settings}`);
	};
	const reading = "While executing ParallelParsingBlockInputFormat: While executing S3";
	assert.equal(await read("s3_max_single_read_retries = 2"), `Code: 499. DB::Exception: InternalError it is: ${reading}. (S3_ERROR)`);
	assert.deepEqual(server.asked, ["HEAD a.csv", "GET a.csv", "GET a.csv"]);
	assert.equal(await read("s3_max_single_read_retries = 3"), "3");

	const write = (tries: number): Promise<string> => {
		server.errors.set("PUT w.csv", { code: "NoSuchKey", times: 2 });
		return client.run(`INSERT INTO a SETTINGS s3_max_unexpected_write_error_retries = ${tries} VALUES (1)`);
	};
	assert.match(
		await write(2),
		/Message: Single part upload failed with NO_SUCH_KEY error, retries 2, Key: w\.\d+\.csv, Bucket: bucket\. \(S3_ERROR\)/,
	);
	assert.equal(await write(3), "");
});

test("asks no more often and no faster than the settings allow", async () => {
	const server = new FakeS3();
	const client = clientOf(server);
	for (let i = 0; i < 4; i++) server.put(`${i}.csv`, `${i}\n`);
	await client.run(`CREATE EXTERNAL TABLE a (a int) SETTINGS ${place}, read_from = '*.csv'`);
	const slowly = async (query: string): Promise<string> => {
		const start = performance.now();
		const result = await client.run(query);
		assert.ok(performance.now() - start > 190, query);
		return result;
	};
	assert.equal(await slowly("SELECT sum(a) FROM a SETTINGS s3_max_get_rps = 20, s3_max_get_burst = 1"), "6");

	// A second is free at the start.
	await client.run(`CREATE EXTERNAL TABLE b (a int) SETTINGS ${place}, write_to = 'b.csv'`);
	assert.equal(await slowly("INSERT INTO b SELECT 1 FROM numbers(6000) SETTINGS max_remote_write_network_bandwidth = 10000"), "");
	assert.equal(await slowly("SELECT count() FROM b SETTINGS max_remote_read_network_bandwidth = 10000"), "6000");
});

test("sizes of parts", async () => {
	const server = new FakeS3();
	const client = clientOf(server);
	await client.run(`CREATE EXTERNAL TABLE a (a int) SETTINGS ${place}, write_to = 'a.csv'`);
	const partsWith = async (settings: string): Promise<string[]> => {
		server.parts.length = 0;
		assert.equal(await client.run(`INSERT INTO a SETTINGS ${settings} VALUES (1), (2), (3), (4), (5), (6), (7)`), "");
		return server.parts.map((part) => part.replaceAll("\n", ""));
	};
	assert.deepEqual(await partsWith("s3_max_single_part_upload_size = 1"), ["1234567"]);
	assert.deepEqual(await partsWith("s3_max_single_part_upload_size = 14"), []);
	const sizes = "s3_max_single_part_upload_size = 6, s3_min_upload_part_size = 2, s3_upload_part_size_multiply_parts_count_threshold = 2";
	assert.deepEqual(await partsWith(sizes), ["123", "4", "56", "7"]);
	assert.deepEqual(await partsWith("s3_strict_upload_part_size = 6"), ["123", "456", "7"]);
});

test("puts many blocks into one file of a binary format", async () => {
	const server = new FakeS3();
	const client = clientOf(server);
	const formats = ["Protobuf", "Avro", "ORC", "Arrow", "ArrowStream", "Parquet", "Native", "RowBinary"];
	for (const format of formats) {
		const settings = `${place}, write_to = 'b/${format}', data_format = '${format}'`;
		assert.equal(await client.run(`CREATE EXTERNAL TABLE ${format} (a int32, b string) SETTINGS ${settings}`), "");
		const rows = "SELECT number, to_string(number) FROM numbers(2500) SETTINGS max_block_size = 1000, min_insert_block_size_rows = 1";
		assert.equal(await client.run(`INSERT INTO ${format} ${rows}`), "", format);
		assert.equal(
			await client.run(`SELECT count(), sum(a), sum(to_int(b)), uniq(_path) FROM ${format}`),
			"2500\t3123750\t3123750\t1",
			format,
		);
	}
	assert.equal(server.objects.size, formats.length);
});

interface Search {
	readonly asked: string[];
	readonly fetch: typeof fetch;
	keys(usesEnvironment?: boolean): ReturnType<typeof awsCredentials>;
}

/** Everything that the search for keys looks at is made up here. */
function searchIn(
	environment: Readonly<Record<string, string>>,
	files: Readonly<Record<string, string>>,
	answers: Readonly<Record<string, string | number>>,
): Search {
	const memory = new MemoryFiles();
	for (const [path, text] of Object.entries(files)) memory.write(path, stringToBytes(text));
	const asked: string[] = [];
	const answer: typeof fetch = async (address, { method = "GET", headers, body } = {}) => {
		const given = [...new Headers(headers)].map(([name, value]) => `${name}=${value}`);
		asked.push([method, String(address), ...given, ...(body ? [String(body)] : [])].join(" "));
		const found = answers[`${method} ${address}`];
		if (found === undefined) throw new Error("nobody there");
		return typeof found === "number" ? new Response("", { status: found }) : new Response(found);
	};
	const host = { environment, files: memory, fullPath: (path: string) => path };
	return { asked, fetch: answer, keys: (usesEnvironment = true) => awsCredentials({ fetch: answer, host, usesEnvironment }) };
}

test("keys from the environment, files and the machine", async () => {
	const later = new Date(Date.now() + 3600_000).toISOString();
	const json = JSON.stringify({ AccessKeyId: "A", SecretAccessKey: "S", Token: "T", Expiration: later });
	const found = { accessKey: "A", secretKey: "S", token: "T" };
	const text = "[other]\naws_access_key_id = O\n\n[default]\n# mine\naws_access_key_id = F\naws_secret_access_key=G\n";
	const files = { "/home/u/.aws/credentials": text };
	const variables = { HOME: "/home/u", AWS_ACCESS_KEY_ID: "E", AWS_SECRET_ACCESS_KEY: "V" };

	// The file counts even if the environment does not, and comes last if it does.
	assert.deepEqual(await searchIn(variables, files, {}).keys(false)(), { accessKey: "F", secretKey: "G", token: undefined });
	assert.deepEqual(await searchIn(variables, files, {}).keys()(), { accessKey: "E", secretKey: "V", token: undefined });

	const machine = "http://169.254.169.254/latest";
	const roles = `${machine}/meta-data/iam/security-credentials`;
	const instance = searchIn({}, {}, { [`PUT ${machine}/api/token`]: "tok", [`GET ${roles}`]: "role\n", [`GET ${roles}/role`]: json });
	const keys = instance.keys();
	assert.deepEqual([await keys(), await keys()], [found, found]);
	assert.deepEqual(instance.asked, [
		`PUT ${machine}/api/token x-aws-ec2-metadata-token-ttl-seconds=21600`,
		`GET ${roles} x-aws-ec2-metadata-token=tok`,
		`GET ${roles}/role x-aws-ec2-metadata-token=tok`,
	]);
	const off = searchIn({ AWS_EC2_METADATA_DISABLED: "TRUE" }, {}, {});
	assert.equal(await off.keys()(), undefined);
	assert.deepEqual(off.asked, []);

	const container = searchIn({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/x" }, {}, { "GET http://169.254.170.2/v2/x": json });
	assert.deepEqual(await container.keys()(), found);
	const url = "http://agent.test/keys";
	const agent = searchIn(
		{ AWS_CONTAINER_CREDENTIALS_FULL_URI: url, AWS_CONTAINER_AUTHORIZATION_TOKEN: "auth" },
		{},
		{ [`GET ${url}`]: json },
	);
	assert.deepEqual(await agent.keys()(), found);
	assert.deepEqual(agent.asked, [`GET ${url} authorization=auth`]);

	const sts = "https://sts.eu-west-1.amazonaws.com/";
	const parts = { AccessKeyId: "A", SecretAccessKey: "S", SessionToken: "T", Expiration: later };
	const xml = Object.entries(parts).map(([name, value]) => `<${name}>${value}</${name}>`);
	const role = {
		AWS_ROLE_ARN: "arn:r",
		AWS_WEB_IDENTITY_TOKEN_FILE: "/token",
		AWS_ROLE_SESSION_NAME: "me",
		AWS_DEFAULT_REGION: "eu-west-1",
	};
	const web = searchIn(role, { "/token": "jwt" }, { [`POST ${sts}`]: `<Credentials>${xml.join("")}</Credentials>` });
	assert.deepEqual(await web.keys()(), found);
	const form = "Action=AssumeRoleWithWebIdentity&RoleSessionName=me&RoleArn=arn%3Ar&WebIdentityToken=jwt&Version=2011-06-15";
	assert.deepEqual(web.asked, [`POST ${sts} content-type=application/x-www-form-urlencoded;charset=UTF-8 ${form}`]);
});

test("tokens of Google", async () => {
	const url = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
	const ask = (given: object | number): Promise<string> => {
		const answer = typeof given === "number" ? given : JSON.stringify(given);
		return googleAuthorization({ fetch: searchIn({}, {}, { [`GET ${url}`]: answer }).fetch })();
	};
	assert.equal(await ask({ access_token: "t", expires_in: 100, token_type: "Bearer" }), "Bearer t");
	await assert.rejects(ask({ access_token: "t" }), /Response should have fields: 'access_token', 'expires_in', 'token_type'/);
	await assert.rejects(ask({ access_token: "t", expires_in: 1, token_type: "Basic" }), /Expected Bearer token, got Basic/);
	await assert.rejects(ask(403), /Failed to request bearer token/);
});
