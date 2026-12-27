import { bytesToString, encodeUtf8 } from "../../common/bstr.ts";

/** Reads what a server of S3 answers: XML, of which only a few elements matter. Texts are byte strings. */

/** Something went wrong, as the server says it. */
export class S3Error extends Error {
	/** The code of HTTP, or 0 if there was no answer. */
	readonly status: number;
	/** Such as `NoSuchKey` or `AccessDenied`. */
	readonly code: string;
	/** Where the bucket is, if that is what is wrong. */
	readonly region: string | undefined;

	constructor(status: number, code: string, message: string, options: { cause?: unknown; region?: string | undefined } = {}) {
		super(message, options);
		this.region = options.region;
		this.name = "S3Error";
		this.status = status;
		this.code = code;
	}
}

export interface S3Object {
	readonly key: string;
	readonly size: number;
	/** Milliseconds since 1970. */
	readonly modified: number;
	readonly etag: string;
}

const entities: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const plain = (text: string): string =>
	text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex?: string, decimal?: string, name = "") => {
		if (hex || decimal) return encodeUtf8(String.fromCodePoint(Number.parseInt((hex ?? decimal)!, hex ? 16 : 10)));
		return entities[name] ?? whole;
	});

/** The insides of all elements of a name. None of the elements that matter has one of the same name in it. */
export function elementsOf(xml: string, name: string): string[] {
	return [...xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${name}>)`, "g"))].map(([, inside = ""]) => inside);
}

/** The text of the first element of a name. */
export function textOf(xml: string, name: string): string | undefined {
	const [found] = elementsOf(xml, name);
	return found === undefined ? undefined : plain(found);
}

export interface S3Page {
	readonly objects: S3Object[];
	/** What the names up to the delimiter have in common, if one was given. */
	readonly folders: string[];
	/** Where the next page starts; none if this is the last one. */
	readonly next?: string | undefined;
}

export function readPage(body: Uint8Array): S3Page {
	const xml = bytesToString(body);
	// Keys can have letters that XML cannot hold.
	const isEncoded = textOf(xml, "EncodingType") === "url";
	const decoded = (text = ""): string =>
		isEncoded ? text.replaceAll("+", " ").replace(/%([0-9a-f]{2})/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16))) : text;
	const objects = elementsOf(xml, "Contents").map((entry) => ({
		key: decoded(textOf(entry, "Key")),
		size: Number(textOf(entry, "Size") ?? 0),
		modified: Date.parse(textOf(entry, "LastModified") ?? "") || 0,
		etag: textOf(entry, "ETag") ?? "",
	}));
	const folders = elementsOf(xml, "CommonPrefixes").map((entry) => decoded(textOf(entry, "Prefix")));
	const truncated = textOf(xml, "IsTruncated") === "true";
	const next = truncated ? textOf(xml, "NextContinuationToken") : undefined;
	if (truncated && !next) throw new S3Error(200, "InvalidResponse", "The listing has no continuation token");
	return { objects, folders, next };
}

const byStatus: Readonly<Record<number, string>> = { 403: "AccessDenied", 404: "NotFound", 412: "PreconditionFailed", 416: "InvalidRange" };

/** What a server says is wrong; an answer without a body has only its status. */
export function readError(status: number, statusText: string, body: Uint8Array): S3Error {
	const xml = bytesToString(body);
	const code = textOf(xml, "Code") ?? byStatus[status] ?? "";
	const message = textOf(xml, "Message") ?? (body.length === 0 ? "No response body." : statusText || `HTTP status ${status}`);
	return new S3Error(status, code, message, { region: textOf(xml, "Region") ?? /expecting ['"]([a-z0-9-]+)['"]/.exec(message)?.[1] });
}
