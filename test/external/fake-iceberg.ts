import type { FakeS3 } from "./fake-s3.ts";

type Json = Record<string, unknown>;

interface Metadata extends Json {
	"last-sequence-number": number;
	"current-snapshot-id"?: string;
	snapshots: Json[];
}

/** Numbers that are too long for JSON stay texts here. */
const parse = (text: string): Json => JSON.parse(text.replace(/(:\s*)(-?\d{16,})/g, '$1"#$2"'));
const write = (value: unknown): string => JSON.stringify(value).replace(/"#(-?\d+)"/g, "$1");

/** A catalog of Iceberg at http://catalog.test, with the namespace `ice`. Other addresses are left to a server of S3. */
export class FakeIceberg {
	readonly tables = new Map<string, Metadata>();
	/** What is done before a change of a table is looked at. */
	beforeCommit: (() => Promise<unknown>) | undefined;
	/** Given with each table. */
	config: Json | undefined;
	isAway = false;
	readonly asked: string[] = [];
	readonly #files: FakeS3;

	constructor(files: FakeS3) {
		this.#files = files;
	}

	readonly fetch: typeof fetch = async (address, init = {}) => {
		const { host, pathname, search } = new URL(String(address));
		if (host !== "catalog.test") return this.#files.fetch(address, init);
		if (this.isAway) throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
		const { method = "GET", headers, body } = init;
		const given = [...new Headers(headers)]
			.filter(([name]) => !/^(content-type|accept-encoding|user-agent)$/.test(name))
			.map((pair) => pair.join("="));
		this.asked.push([method, pathname + search, ...given].join(" "));
		if (method === "POST" && !pathname.endsWith("/tables")) await this.beforeCommit?.();
		const [status, answer] = this.#answer(method, pathname, body ? parse(new TextDecoder().decode(body as Uint8Array)) : {});
		return new Response(status === 204 ? null : write(answer), { status });
	};

	#answer(method: string, path: string, body: Json): readonly [status: number, answer?: unknown] {
		if (path === "/v1/config") return [200, { defaults: { prefix: "pre" }, overrides: {} }];
		const [, namespace, isTables, name] = /^\/v1\/pre\/namespaces\/([^/]+)(\/tables)?(?:\/([^/]+))?$/.exec(path) ?? [];
		if (namespace !== "ice") return [404, { error: "no such namespace" }];
		if (!isTables) return [200, { namespace: ["ice"] }];
		if (method === "POST" && !name) {
			const { name, location, schema } = body as { name: string; location: string; schema: Json };
			if (this.tables.has(name)) return [409, { error: "there is one" }];
			const uuid = `00000000-0000-0000-0000-${String(this.tables.size).padStart(12, "0")}`;
			const schemas = [{ "schema-id": 0, ...schema }];
			const facts = { "format-version": 2, "table-uuid": uuid, location, "current-schema-id": 0, schemas };
			this.tables.set(name, { ...facts, "last-sequence-number": 0, snapshots: [] });
			return [200, this.#table(name)];
		}
		if (!name) return [200, { identifiers: Array.from(this.tables.keys(), (name) => ({ namespace: ["ice"], name })) }];
		const table = this.tables.get(name);
		if (!table) return [404, { error: "no such table" }];
		if (method === "DELETE") {
			this.tables.delete(name);
			return [204];
		}
		if (method === "POST") {
			type Commit = { requirements: Json[]; updates: [{ snapshot: Json }] };
			const { requirements, updates } = body as unknown as Commit;
			const expected = requirements.find(({ type }) => type === "assert-ref-snapshot-id")!["snapshot-id"];
			if ((table["current-snapshot-id"] ?? null) !== expected) return [409, { error: "somebody was faster" }];
			const { snapshot } = updates[0];
			table.snapshots.push(snapshot);
			table["current-snapshot-id"] = String(snapshot["snapshot-id"]);
			table["last-sequence-number"] = Number(snapshot["sequence-number"]);
		}
		return [200, this.#table(name)];
	}

	#table(name: string): Json {
		return { metadata: this.tables.get(name), ...(this.config && { config: this.config }) };
	}
}
