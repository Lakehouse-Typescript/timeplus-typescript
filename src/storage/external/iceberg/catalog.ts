import type { NameAndType } from "../../../common/block.ts";
import { type ByteString, bytesToString, decodeUtf8, encodeUtf8, stringToBytes } from "../../../common/bstr.ts";
import { joinBytes } from "../../../common/compression/transform.ts";
import { DbError, toDbError } from "../../../common/errors.ts";
import type { Settings } from "../../../common/settings.ts";
import type { CredentialsSource } from "../../../connectors/s3/credentials.ts";
import { hashBody, signHeaders } from "../../../connectors/s3/signature.ts";
import { checkUrl, Download, HttpError, type HttpHeaders, networkError, type WebAccess } from "../../http.ts";
import { parseJson, writeJson } from "./json.ts";
import { readTableMetadata, type TableMetadata } from "./metadata.ts";
import { schemaOfColumns } from "./schema.ts";

/** Asks a catalog of Iceberg tables over its REST protocol. */

/** Milliseconds that a change may take. */
const PATIENCE = 10_000;

export interface CatalogOptions {
	readonly web: WebAccess | undefined;
	readonly settings: Settings;
	readonly url: string;
	/** What the catalog calls the place of its tables. */
	readonly warehouse: ByteString;
	/** `Name: value`, sent with each request. */
	readonly authHeader: string;
	/** Requests are signed as those for services of Amazon. */
	readonly signing?: { readonly credentials: CredentialsSource; readonly region: string; readonly service: string };
	/** The value of `Authorization`, and the project at Google that pays. */
	readonly google?: { readonly authorization: () => Promise<string>; readonly project: string };
	/** The catalog should give keys for the files of its tables. */
	readonly asksForKeys: boolean;
	readonly log: (message: string) => void;
}

export interface TablePath {
	/** Its parts have points between them. */
	readonly namespace: ByteString;
	readonly name: ByteString;
}

/** What a table must still be like for a change, and the change. */
export interface TableCommit {
	readonly requirements: readonly object[];
	readonly updates: readonly object[];
}

interface Change {
	/** What it is called in errors. */
	readonly name: "create" | "delete" | "commit";
	readonly path: string;
	/** Without one, the request is a `DELETE`. */
	readonly body?: object;
}

const encodeName = (name: ByteString): string => encodeURIComponent(decodeUtf8(name));
/** Parts of a namespace are parted by a character that no name has. */
const encodeNamespace = (name: ByteString): string => name.split(".").map(encodeName).join("%1F");

const noKeys = (): DbError => new DbError("AWS_ERROR", "No AWS credentials available");

export class RestCatalog {
	readonly #options: CatalogOptions;
	readonly #base: string;
	readonly #header: readonly [name: string, value: string] | undefined;
	/** What the catalog puts before the paths of tables. */
	#prefix = "";

	private constructor(options: CatalogOptions) {
		this.#options = options;
		const { url, authHeader } = options;
		this.#base = url.endsWith("v1") ? url : `${url}${url === "" || url.endsWith("/") ? "" : "/"}v1`;
		if (authHeader === "") return;
		const colon = authHeader.indexOf(":");
		if (colon < 0) throw new DbError("BAD_ARGUMENTS", "Unexpected format of auth header");
		this.#header = [authHeader.slice(0, colon), authHeader.slice(colon + 1)];
	}

	/** Gets to know the catalog. */
	static async open(options: CatalogOptions): Promise<RestCatalog> {
		const catalog = new RestCatalog(options);
		if (options.signing && !(await options.signing.credentials())) throw noKeys();
		const answer = await catalog.#get(`config?warehouse=${encodeName(options.warehouse)}`);
		type Facts = { readonly prefix?: string } | undefined;
		const { defaults, overrides } = parseJson(answer) as { defaults?: Facts; overrides?: Facts };
		const prefix = (overrides?.prefix ?? defaults?.prefix ?? "").replace(/\/+$/, "");
		catalog.#prefix = prefix && `${prefix}/`;
		return catalog;
	}

	#namespace(name: ByteString): string {
		return `${this.#prefix}namespaces/${encodeNamespace(name)}`;
	}

	#table({ namespace, name }: TablePath): string {
		return `${this.#namespace(namespace)}/tables/${encodeName(name)}`;
	}

	/** Those that tell the catalog who asks. */
	async #headers(method: string, url: string, body: Uint8Array): Promise<HttpHeaders> {
		const { signing, google } = this.#options;
		if (this.#header) return [this.#header];
		if (signing) {
			const credentials = await signing.credentials();
			if (!credentials) throw noKeys();
			const { host, pathname, searchParams } = new URL(url);
			const query = Array.from(searchParams, ([name, value]) => [encodeUtf8(name), encodeUtf8(value)] as const);
			const request = { method, host, path: encodeUtf8(decodeURIComponent(pathname)), query };
			return signHeaders(request, [], await hashBody(body), credentials, signing);
		}
		if (!google) return [];
		const project: HttpHeaders = google.project ? [["x-goog-user-project", google.project]] : [];
		return [["Authorization", await google.authorization()], ...project];
	}

	async #get(path: string, more: HttpHeaders = []): Promise<Uint8Array> {
		const { web, settings } = this.#options;
		const url = `${this.#base}/${path}`;
		const download = new Download(url, { web, settings, headers: [...more, ...(await this.#headers("GET", url, new Uint8Array()))] });
		const parts: Uint8Array[] = [];
		for await (const part of download) parts.push(part);
		return joinBytes(parts);
	}

	async #change({ name, path, body }: Change): Promise<Uint8Array> {
		const url = `${this.#base}/${path}`;
		const web = checkUrl(this.#options.web, url);
		const bytes = stringToBytes(body ? writeJson(body) : "") as Uint8Array<ArrayBuffer>;
		const method = body ? "POST" : "DELETE";
		const headers = new Headers(body && { "Content-Type": "application/json" });
		for (const [header, value] of await this.#headers(method, url, bytes)) headers.set(header, value);
		let status: number;
		let answer: Uint8Array;
		try {
			const response = await web.fetch(url, { method, headers, ...(body && { body: bytes }), signal: AbortSignal.timeout(PATIENCE) });
			status = response.status;
			answer = new Uint8Array(await response.arrayBuffer());
		} catch (error) {
			throw networkError(error, url);
		}
		if (status < 300) return answer;
		const isConflict = name === "commit" && status === 409;
		const message = `Failed to ${name} table, HTTP response code=${status}, body=${bytesToString(answer)}`;
		throw new DbError(isConflict ? "ICEBERG_CONFLICT_ERROR" : "ICEBERG_CATALOG_ERROR", message);
	}

	async hasNamespace(name: ByteString): Promise<boolean> {
		try {
			await this.#get(this.#namespace(name));
			return true;
		} catch (error) {
			if (!(error instanceof HttpError)) throw error;
			if (error.status === 404) return false;
			throw error.addMessage(`Failed to get namespace ${name}`);
		}
	}

	async tableNames(namespace: ByteString): Promise<ByteString[]> {
		const names: ByteString[] = [];
		for (let page = ""; ; ) {
			const answer = await this.#get(`${this.#namespace(namespace)}/tables${page}`);
			if (answer.length === 0) return names;
			type Page = { identifiers?: readonly { name: ByteString }[]; "next-page-token"?: ByteString | null };
			const { identifiers, "next-page-token": next } = parseJson(answer) as Page;
			if (!identifiers) throw new DbError("LOGICAL_ERROR", `Cannot parse result: while parsing JSON: ${bytesToString(answer)}`);
			for (const { name } of identifiers) names.push(name);
			if (!next) return names;
			page = `?pageToken=${encodeName(next)}`;
		}
	}

	/** Undefined if there is no such table. */
	async #find(path: TablePath): Promise<TableMetadata | undefined> {
		let answer: Uint8Array;
		try {
			const more: HttpHeaders = this.#options.asksForKeys ? [["X-Iceberg-Access-Delegation", "vended-credentials"]] : [];
			answer = await this.#get(this.#table(path), more);
		} catch (error) {
			if (!(error instanceof HttpError)) throw error;
			if (error.status === 404) return undefined;
			throw error.addMessage(`Failed to fetch table metadata of table ${path.name} in namespace ${path.namespace}`);
		}
		return readTableMetadata(answer);
	}

	/** Undefined also if the catalog cannot say it, which then stands in the log. */
	async findTable(path: TablePath): Promise<TableMetadata | undefined> {
		try {
			return await this.#find(path);
		} catch (error) {
			this.#options.log(toDbError(error).display());
			return undefined;
		}
	}

	async getTable(path: TablePath): Promise<TableMetadata> {
		const found = await this.#find(path);
		if (found) return found;
		throw new DbError("ICEBERG_CATALOG_ERROR", `Table not found from iceberg catalog: namespace=${path.namespace} table=${path.name}`);
	}

	async createTable({ namespace, name }: TablePath, location: ByteString, columns: readonly NameAndType[]): Promise<void> {
		const body = { name, schema: schemaOfColumns(columns), "stage-create": false, location };
		await this.#change({ name: "create", path: `${this.#namespace(namespace)}/tables`, body });
	}

	async deleteTable(path: TablePath): Promise<void> {
		await this.#change({ name: "delete", path: this.#table(path) });
	}

	/** Changes a table, and tells what it is like then. */
	async commit(path: TablePath, commit: TableCommit): Promise<TableMetadata> {
		const { namespace, name } = path;
		const body = { identifier: { namespace: namespace.split("."), name }, ...commit };
		return readTableMetadata(await this.#change({ name: "commit", path: this.#table(path), body }));
	}
}
