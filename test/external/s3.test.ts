import assert from "node:assert/strict";
import { test } from "node:test";
import { bytesToString, stringToBytes } from "../../src/common/bstr.ts";
import { S3Client, S3Error, type S3Options } from "../../src/connectors/s3/client.ts";
import { parseS3Url, regionOf } from "../../src/connectors/s3/location.ts";
import { hashBody, presign, signHeaders } from "../../src/connectors/s3/signature.ts";

const now = Date.UTC(2026, 11, 25, 10, 30, 5);
const keys = { accessKey: "AKIDEXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };

/** The expected values are those of botocore, the client of Amazon itself. */
test("signatures", async () => {
	const signature = (signed: readonly (readonly [string, string])[]): string | undefined =>
		/Signature=(\w+)$/.exec(signed.find(([name]) => name === "authorization")![1])?.[1];
	const list = {
		method: "GET",
		host: "bucket.s3.eu-west-1.amazonaws.com",
		path: "/a b/\xc3\xa4+c?.txt",
		query: [
			["list-type", "2"],
			["prefix", "x/y z"],
			["delimiter", "/"],
		],
	} as const;
	const nothing = await hashBody(new Uint8Array());
	const place = { region: "eu-west-1", service: "s3" };
	assert.equal(
		signature(signHeaders(list, [], nothing, keys, place, now)),
		"519bbf086b8daa321ff47c6fcdbc380391e7020425bb0ada71a80a8d263d90ee",
	);
	const put = { method: "PUT", host: "localhost:17070", path: "/bucket/key", query: [] };
	const headers = [
		["x-amz-meta-k", "two   spaces "],
		["x-amz-copy-source", "/bucket/a%20b"],
	] as const;
	const withToken = { ...keys, token: "TOKEN/+=" };
	const body = await hashBody(stringToBytes("body"));
	assert.equal(
		signature(signHeaders(put, headers, body, withToken, { region: "us-east-1", service: "s3" }, now)),
		"1dafddffb6d833d53b62de82220187710a5bbe11e4497779ca221518eb713c41",
	);
	const get = { method: "GET", host: "bucket.s3.amazonaws.com", path: "/key", query: [] };
	assert.match(
		presign(get, withToken, { region: "us-east-1", service: "s3" }, 600, { now }),
		/&X-Amz-Signature=cc081af18d69628db59d41ca7d2f5ae6260077bb29c8c09485fed875cbdbfd6d$/,
	);
	const kafka = { method: "GET", host: "kafka.us-west-2.amazonaws.com", path: "/", query: [["Action", "kafka-cluster:Connect"]] } as const;
	assert.match(
		presign(kafka, keys, { region: "us-west-2", service: "kafka-cluster" }, 900, { now, payload: nothing }),
		/&X-Amz-Signature=ba3498d75ea3c8f1a70979fb17605134eafe45e36615c6ffc3b4be35dcaef8b4$/,
	);
});

/** Cases from the tests of Proton. */
test("addresses", () => {
	const short = (url: string): string => {
		const { endpoint, bucket, key, isVirtualHosted, versionId } = parseS3Url(url);
		return [endpoint, bucket, key, isVirtualHosted, versionId ?? ""].join(" ");
	};
	const link = "https://bucket.vpce-07a1cd78f1bd55c5f-j3a3vg6w.s3.us-east-1.vpce.amazonaws.com";
	const cases = {
		"https://bucketname.s3.us-east-2.amazonaws.com/data": "https://s3.us-east-2.amazonaws.com bucketname data true ",
		"https://bucketname.s3.us-east-2.amazonaws.com/data?a=1&b=2": "https://s3.us-east-2.amazonaws.com bucketname data?a=1&b=2 true ",
		"https://bucketname.s3.us-east-2.amazonaws.com/data?a=1&versionId=v": "https://s3.us-east-2.amazonaws.com bucketname data true v",
		"https://bucketname.s3.us-east-2.amazonaws.com/data?versionId": "https://s3.us-east-2.amazonaws.com bucketname data true ",
		"https://s3.region.amazonaws.com/bucket-name/key/key": "https://s3.region.amazonaws.com bucket-name key/key false ",
		"https://bucketname.dots-are-allowed.s3-us-east-2.amazonaws.com/data":
			"https://s3-us-east-2.amazonaws.com bucketname.dots-are-allowed data true ",
		"https://test-perf-bucket--eun1-az1--x-s3.s3express-eun1-az1.eu-north-1.amazonaws.com/test.csv":
			"https://s3express-eun1-az1.eu-north-1.amazonaws.com test-perf-bucket--eun1-az1--x-s3 test.csv true ",
		[`${link}/root/nested/file.txt`]: `${link} root nested/file.txt false `,
		"http://localhost:9000/bucket/a%20b": "http://localhost:9000 bucket a b false ",
		"s3://my-bucket/a/b": "https://s3.amazonaws.com my-bucket a/b true ",
	};
	for (const [url, expected] of Object.entries(cases)) assert.equal(short(url), expected, url);
	assert.throws(() => parseS3Url("https://s3.region.amazonaws.com/bucket-name//"), /Invalid S3 key: '\/'/);
	assert.throws(() => parseS3Url("https://s3.region.amazonaws.com/b/key"), /Bucket name length is out of bounds/);
	assert.equal(regionOf("https://s3.us-east-2.amazonaws.com"), "us-east-2");
	assert.equal(regionOf("https://s3.amazonaws.com"), undefined);
});

type Answer = (request: { method: string; url: URL; headers: Headers; body: string }) => Response | Error;

/** A client whose requests get these answers, one after the other. */
function clientWith(answers: Answer[], options: Partial<S3Options> = {}): { client: S3Client; asked: string[] } {
	const asked: string[] = [];
	const answer: typeof fetch = async (address, { method = "GET", headers, body } = {}) => {
		const url = new URL(String(address));
		asked.push(`${method} ${url.host}${url.pathname}${url.search}`);
		const next = answers.shift();
		assert.ok(next, `there is no answer for ${asked.at(-1)}`);
		const found = next({ method, url, headers: new Headers(headers), body: body ? bytesToString(body as Uint8Array) : "" });
		if (found instanceof Error) throw found;
		return found;
	};
	const location = parseS3Url("https://s3.amazonaws.com/bucket/");
	return { client: new S3Client({ fetch: answer, location, credentials: keys, retries: 1, ...options }), asked };
}

const failure = (status: number, code: string, more = ""): Response =>
	new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>Why &amp; how</Message>${more}</Error>`, { status });

test("goes on where an answer broke off", async () => {
	const content = "0123456789";
	const { client } = clientWith([
		() => new Response("0123", { headers: { "content-length": "10", etag: '"e"' } }),
		({ headers }) => {
			assert.equal(headers.get("range"), "bytes=4-");
			assert.equal(headers.get("if-match"), '"e"');
			return new Response(content.slice(4), { status: 206, headers: { "content-length": "6" } });
		},
		// This server does not know ranges.
		() => new Response(content, { headers: { "content-length": "10" } }),
	]);
	assert.equal(bytesToString(await client.get("k")), content);
	assert.equal(bytesToString(await client.get("k", { start: 3, end: 6 })), "345");
});

test("tries again, but not when that does not help", async () => {
	const { client, asked } = clientWith([
		() => failure(503, "SlowDown"),
		() => new Response(""),
		() => new Error("no route"),
		() => new Error("no route"),
		() => failure(403, "AccessDenied"),
		// Some answers begin well and end with an error.
		() => new Response("<UploadId>id</UploadId>"),
		() => new Response("", { headers: { etag: '"1"' } }),
		() => failure(200, "InternalError"),
		({ body }) => {
			assert.match(body, /<Part><PartNumber>1<\/PartNumber><ETag>&quot;1&quot;<\/ETag><\/Part>/);
			return new Response("<CompleteMultipartUploadResult/>");
		},
	]);
	await client.put("k", stringToBytes("v"));
	await assert.rejects(client.put("k", stringToBytes("v")), (error: S3Error) => error.status === 0 && error.message === "no route");
	await assert.rejects(client.get("k"), (error: S3Error) => error.code === "AccessDenied" && error.message === "Why & how");
	const upload = client.upload("large", { mostAtOnce: 1 });
	await upload.write(new Uint8Array((5 << 20) + 1));
	await upload.write(new Uint8Array(11 << 20));
	await upload.finish();
	assert.equal(asked.length, 9);
});

test("finds the region of a bucket", async () => {
	const { client, asked } = clientWith([
		() => failure(301, "PermanentRedirect", "<Region>eu-central-1</Region>"),
		({ headers }) => {
			assert.match(headers.get("authorization")!, /\/eu-central-1\/s3\/aws4_request/);
			return new Response("x");
		},
	]);
	await client.get("k");
	assert.deepEqual(asked, ["GET s3.amazonaws.com/bucket/k", "GET s3.eu-central-1.amazonaws.com/bucket/k"]);
});

test("lists and deletes", async () => {
	const entry = (key: string): string =>
		`<Contents><Key>${key}</Key><Size>3</Size><LastModified>2026-01-02T03:04:05.000Z</LastModified><ETag>&quot;e&quot;</ETag></Contents>`;
	const { client, asked } = clientWith([
		() =>
			new Response(
				`<ListBucketResult><EncodingType>url</EncodingType><IsTruncated>true</IsTruncated><NextContinuationToken>t+1</NextContinuationToken>${entry("a+b%2Bc")}</ListBucketResult>`,
			),
		() => new Response(`<ListBucketResult>${entry("x&lt;y")}<CommonPrefixes><Prefix>d/</Prefix></CommonPrefixes></ListBucketResult>`),
		({ headers, body }) => {
			assert.ok(headers.get("content-md5"));
			assert.match(body, /<Object><Key>x&lt;y<\/Key><\/Object>/);
			return failure(501, "NotImplemented");
		},
		() => new Response(null, { status: 204 }),
		() => failure(404, "NoSuchKey"),
	]);
	const pages = [];
	for await (const page of client.list("p", { delimiter: "/" })) pages.push(page);
	assert.deepEqual(
		pages.map(({ objects, folders }) => [objects.map(({ key }) => key), folders]),
		[
			[["a b+c"], []],
			[["x<y"], ["d/"]],
		],
	);
	assert.deepEqual(pages[0]!.objects[0], { key: "a b+c", size: 3, modified: Date.UTC(2026, 0, 2, 3, 4, 5), etag: '"e"' });
	assert.match(asked[1]!, /continuation-token=t%2B1/);
	// A server that cannot delete many at once gets one request for each.
	await client.deleteMany(["x<y", "gone"]);
	assert.deepEqual(asked.slice(3), ["DELETE s3.amazonaws.com/bucket/x%3Cy", "DELETE s3.amazonaws.com/bucket/gone"]);
});

test("stops when it is told to", async () => {
	const { client } = clientWith(
		Array.from({ length: 50 }, () => () => new Error("no route")),
		{ retries: 50 },
	);
	const start = Date.now();
	await assert.rejects(client.get("k", { signal: AbortSignal.timeout(100) }), { name: "TimeoutError" });
	assert.ok(Date.now() - start < 1000);
	await assert.rejects(client.get("a/../b"), S3Error);
});

test("a range closes on its last byte even when the server ignores the range and keeps streaming", async () => {
	let canceled = false;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(stringToBytes("01"));
			controller.enqueue(stringToBytes("23456789"));
		},
		cancel() {
			canceled = true;
			return new Promise<void>(() => {});
		},
	});
	const { client, asked } = clientWith([() => new Response(body)]);
	assert.equal(bytesToString(await client.get("k", { start: 3, end: 6 })), "345");
	assert.equal(canceled, true);
	assert.equal(body.locked, false);
	assert.equal(asked.length, 1);
});

test("an aborted read releases even a stalled server and skips retries", async () => {
	const stop = new AbortController();
	const reason = new Error("stop reading");
	let canceled: unknown;
	const body = new ReadableStream<Uint8Array>(
		{
			pull() {
				stop.abort(reason);
			},
			cancel(error) {
				canceled = error;
			},
		},
		{ highWaterMark: 0 },
	);
	const { client, asked } = clientWith([() => new Response(body)]);
	await assert.rejects(client.get("k", { signal: stop.signal }), (error) => error === reason);
	assert.equal(body.locked, false);
	assert.equal(canceled, reason);
	assert.equal(asked.length, 1);
});

test("object reads preserve bytes from a reused buffer and release on early cancellation", async () => {
	const chunk = new Uint8Array(1);
	const bytes = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (chunk[0] === 3) return controller.close();
				chunk[0]++;
				controller.enqueue(chunk);
			},
		},
		{ highWaterMark: 0 },
	);
	const unused = new ReadableStream<Uint8Array>();
	const { client } = clientWith([() => new Response(bytes), () => new Response(unused)]);
	assert.deepEqual(await client.get("k"), Uint8Array.of(1, 2, 3));
	assert.equal(bytes.locked, false);
	await (await client.open("k")).cancel();
	assert.equal(unused.locked, false);
});

test("object pagination rejects missing and repeated continuation tokens", async () => {
	for (const tokens of [["a", "b", "a"], [""]]) {
		const { client, asked } = clientWith(
			tokens.map((token) => () => new Response(`<IsTruncated>true</IsTruncated><NextContinuationToken>${token}</NextContinuationToken>`)),
		);
		const pages = client.list();
		for (let index = 1; index < tokens.length; index++) assert.equal((await pages.next()).done, false);
		await assert.rejects(pages.next(), { code: "InvalidResponse" });
		assert.equal(asked.length, tokens.length);
	}
});

test("cancellation stops a pending request and discards a late response", async () => {
	const stop = new AbortController();
	const reason = new Error("stopped");
	let send!: (response: Response) => void;
	const waiting = new Promise<Response>((resolve) => {
		send = resolve;
	});
	const { client } = clientWith([], {
		fetch: async () => {
			stop.abort(reason);
			return waiting;
		},
	});
	await assert.rejects(client.get("k", { signal: stop.signal }), (error) => error === reason);
	const canceled = new Promise<void>((resolve) => {
		send(new Response(new ReadableStream({ cancel: () => resolve() })));
	});
	await canceled;
});
