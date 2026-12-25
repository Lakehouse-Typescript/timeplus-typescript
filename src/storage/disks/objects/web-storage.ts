import { bytesToString } from "../../../common/bstr.ts";
import { DbError, toDbError } from "../../../common/errors.ts";
import { escapeFileName } from "../../file-name.ts";
import { HttpError, networkError, type WebAccess } from "../../http.ts";
import type { ListedObject, ObjectStorage, StoredObject } from "./storage.ts";

const never = (): never => {
	throw new DbError("NOT_IMPLEMENTED", "Only read-only operations are supported");
};

/** Reads files of a web server that gives them as they are. Each folder there has a file `.index` that says what is in it. */
export class WebStorage implements ObjectStorage {
	readonly kind = "Web";
	readonly prefix = "";
	readonly bucket = "";
	readonly #web: WebAccess;
	readonly #url: string;

	/** `url` ends with a slash. */
	constructor(web: WebAccess, url: string) {
		this.#web = web;
		this.#url = url;
	}

	/** Gives nothing if there is no such file. */
	async #get(path: string, range?: string): Promise<{ bytes: Uint8Array; isPart: boolean } | undefined> {
		const url = `${this.#url}${path}`;
		for (let attempt = 1; ; attempt++) {
			try {
				const headers = { "Accept-Encoding": "identity", ...(range && { Range: range }) };
				const answer = await this.#web.fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
				const bytes = new Uint8Array(await answer.arrayBuffer());
				if (answer.status === 404) return undefined;
				if (answer.ok) return { bytes, isPart: answer.status === 206 };
				throw new HttpError(url, answer, bytes);
			} catch (error) {
				const isFinal = error instanceof HttpError && error.status < 500 && error.status !== 429;
				if (isFinal || attempt === 10) throw networkError(error, url);
				await new Promise((wake) => setTimeout(wake, Math.min(10_000, 100 * 2 ** (attempt - 1))));
			}
		}
	}

	async read({ key, size }: StoredObject, start: number, end: number): Promise<Uint8Array> {
		const at = key.lastIndexOf("/") + 1;
		const dot = key.lastIndexOf(".");
		const [stem, extension] = dot > at ? [key.slice(at, dot), key.slice(dot)] : [key.slice(at), ""];
		const path = `${key.slice(0, at)}${escapeFileName(stem)}${extension}`;
		const isWhole = start === 0 && end === size;
		const found = await this.#get(path, isWhole ? undefined : `bytes=${start}-${end - 1}`);
		if (!found) throw new DbError("FILE_DOESNT_EXIST", `There is no path ${key}`);
		return isWhole || found.isPart ? found.bytes : found.bytes.subarray(start, end);
	}

	/** Reads the lists of a folder and of those in it. */
	async list(prefix: string): Promise<ListedObject[]> {
		const found: ListedObject[] = [];
		const folder = prefix.replace(/\/$/, "");
		const path = (name: string): string => (folder === "" ? name : `${folder}/${name}`);
		let index: Awaited<ReturnType<WebStorage["read"]>> | undefined;
		try {
			index = (await this.#get(path(".index")))?.bytes;
		} catch (error) {
			const { codeName, message } = toDbError(error);
			throw new DbError(codeName, `${message}: while loading disk metadata`);
		}
		for (const line of bytesToString(index ?? new Uint8Array(0)).split("\n")) {
			if (line === "") continue;
			const [name = "", isFolder, size = "0"] = line.split("\t");
			if (isFolder === "1" || isFolder === "true") found.push(...(await this.list(path(name))));
			else found.push({ key: path(name), size: Number(size), modified: 0 });
		}
		return found;
	}

	write = never;
	create = never;
	copy = never;
	remove = never;
	newKey = never;
	has = never;
	about = never;
	ofBucket = never;
}
