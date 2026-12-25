/** A server of S3 in memory with one bucket, `bucket`, that is used in place of `fetch`. */
export class FakeS3 {
	readonly objects = new Map<string, Uint8Array>();
	/** So many objects are listed in a page. */
	pageSize = 1000;
	/** So many requests fail before the next one works. */
	failures = 0;
	/** The error that so many requests get for a key, such as `GET a.csv`. */
	readonly errors = new Map<string, { code: string; times: number }>();
	/** Texts of the parts of the last object that came in several. */
	readonly parts: string[] = [];
	readonly asked: string[] = [];

	readonly fetch: typeof fetch = async (address, { method = "GET", body } = {}) => {
		const url = new URL(String(address));
		const [, bucket, key = ""] = /^\/([^/]*)\/?(.*)$/.exec(decodeURIComponent(url.pathname))!;
		this.asked.push(`${method} ${key || (url.searchParams.get("prefix") ?? "")}`.trim());
		const failed = (status: number, code: string): Response =>
			new Response(method === "HEAD" ? null : `<Error><Code>${code}</Code><Message>${code} it is</Message></Error>`, { status });
		if (this.failures > 0) {
			this.failures--;
			return failed(503, "SlowDown");
		}
		const error = this.errors.get(`${method} ${key.replace(/\.\d{17}/, "")}`);
		if (error && error.times-- > 0) return failed(error.code === "NoSuchKey" ? 404 : 500, error.code);
		if (bucket !== "bucket") return failed(404, "NoSuchBucket");
		if (method === "POST" && url.searchParams.has("uploads")) {
			return new Response("<InitiateMultipartUploadResult><UploadId>1</UploadId></InitiateMultipartUploadResult>");
		}
		if (method === "POST") {
			this.objects.set(key, new TextEncoder().encode(this.parts.join("|")));
			return new Response('<CompleteMultipartUploadResult><ETag>"1"</ETag></CompleteMultipartUploadResult>');
		}
		if (url.searchParams.has("partNumber")) {
			this.parts[Number(url.searchParams.get("partNumber")) - 1] = new TextDecoder().decode(body as Uint8Array);
			return new Response("", { headers: { etag: '"1"' } });
		}
		if (method === "PUT") {
			this.objects.set(key, new Uint8Array(body as Uint8Array));
			return new Response("", { headers: { etag: '"1"' } });
		}
		if (key === "") return method === "HEAD" ? new Response(null) : this.#list(url.searchParams);
		const bytes = this.objects.get(key);
		if (!bytes) return failed(404, "NoSuchKey");
		const content = method === "HEAD" ? null : (bytes as Uint8Array<ArrayBuffer>);
		return new Response(content, { headers: { "content-length": String(bytes.length) } });
	};

	#list(query: URLSearchParams): Response {
		const after = query.get("continuation-token") ?? "";
		const keys = [...this.objects.keys()].filter((key) => key.startsWith(query.get("prefix") ?? "") && key > after).sort();
		const page = keys.slice(0, this.pageSize);
		const entries = page.map((key) => `<Contents><Key>${key}</Key><Size>${this.objects.get(key)!.length}</Size></Contents>`);
		const more = keys.length > page.length;
		const next = more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : "";
		return new Response(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${next}${entries.join("")}</ListBucketResult>`);
	}

	put(key: string, text: string): void {
		this.objects.set(key, new TextEncoder().encode(text));
	}

	/** The objects with their texts; the time in their names is left out. */
	get texts(): string[] {
		return Array.from(this.objects, ([key, bytes]) => `${key.replace(/\d{17}/, "T")}: ${new TextDecoder().decode(bytes)}`).sort();
	}
}
