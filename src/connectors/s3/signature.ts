import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { digest, hmac, sha256 } from "../../common/hash/digest.ts";

/** Signs requests to services of Amazon, and to those that work the same way (Signature Version 4). */

export interface AwsCredentials {
	readonly accessKey: string;
	readonly secretKey: string;
	/** For keys that end after some time. */
	readonly token?: string | undefined;
}

export interface SigningPlace {
	readonly region: string;
	/** Such as `s3`. */
	readonly service: string;
}

/** Parts of an address; names and values as they are, not encoded. All texts are byte strings. */
export interface RequestToSign {
	readonly method: string;
	readonly host: string;
	readonly path: string;
	readonly query: readonly (readonly [name: string, value: string])[];
}

const algorithm = "AWS4-HMAC-SHA256";
/** Stands for the hash of a body that is not part of the signature. */
export const unsignedPayload = "UNSIGNED-PAYLOAD";

export const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const hashText = (text: string): string => toHex(digest(sha256, stringToBytes(text)));

/** Writes every byte as `%XX` that is not a letter, a digit or one of `-._~`. */
export const encodePart = (text: string): string =>
	text.replace(/[^A-Za-z0-9\-._~]/g, (letter) => `%${letter.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);

export const encodePath = (path: string): string => path.split("/").map(encodePart).join("/");

/** The names and values of a query in the order of the signature. */
export function encodeQuery(query: RequestToSign["query"]): string {
	return query
		.map(([name, value]) => [encodePart(name), encodePart(value)] as const)
		.sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
		.map(([name, value]) => `${name}=${value}`)
		.join("&");
}

/** SHA-256 of a body. The engine of the browser or of Node does it faster where it is there. */
export async function hashBody(bytes: Uint8Array): Promise<string> {
	if (bytes.length < 4096 || !globalThis.crypto?.subtle) return toHex(digest(sha256, bytes));
	return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)));
}

const timeText = (time: number): string => new Date(time).toISOString().replace(/[-:]|\.\d+/g, "");

interface Signature {
	readonly signature: string;
	readonly scope: string;
	readonly signed: string;
}

function sign(
	{ method, host, path, query }: RequestToSign,
	headers: readonly (readonly [name: string, value: string])[],
	payload: string,
	time: string,
	{ region, service }: SigningPlace,
	secretKey: string,
): Signature {
	const all = [["host", host] as const, ...headers]
		.map(([name, value]) => [name.toLowerCase(), value.trim().replace(/ +/g, " ")] as const)
		.sort(([a], [b]) => (a < b ? -1 : 1));
	const signed = all.map(([name]) => name).join(";");
	const lines = [method, encodePath(path), encodeQuery(query), ...all.map(([name, value]) => `${name}:${value}`), "", signed, payload];
	const day = time.slice(0, 8);
	const scope = `${day}/${region}/${service}/aws4_request`;
	const text = [algorithm, time, scope, hashText(lines.join("\n"))].join("\n");
	let key = stringToBytes(`AWS4${secretKey}`);
	for (const part of [day, region, service, "aws4_request", text]) key = hmac(sha256, key, stringToBytes(part));
	return { signature: toHex(key), scope, signed };
}

/** The headers that a request needs besides its own ones, which must be given to be signed. `payload` is the hash of the body. */
export function signHeaders(
	request: RequestToSign,
	headers: readonly (readonly [name: string, value: string])[],
	payload: string,
	{ accessKey, secretKey, token }: AwsCredentials,
	place: SigningPlace,
	now = Date.now(),
): [name: string, value: string][] {
	const time = timeText(now);
	const own: [string, string][] = [
		["x-amz-content-sha256", payload],
		["x-amz-date", time],
	];
	if (token) own.push(["x-amz-security-token", token]);
	const { signature, scope, signed } = sign(request, [...headers, ...own], payload, time, place, secretKey);
	return [...own, ["authorization", `${algorithm} Credential=${accessKey}/${scope}, SignedHeaders=${signed}, Signature=${signature}`]];
}

/** The query of an address that works for some seconds without any headers. */
export function presign(
	request: RequestToSign,
	{ accessKey, secretKey, token }: AwsCredentials,
	place: SigningPlace,
	seconds: number,
	{ payload = unsignedPayload, now = Date.now() }: { payload?: string; now?: number } = {},
): string {
	const time = timeText(now);
	const query: [string, string][] = [
		...request.query.map(([name, value]): [string, string] => [name, value]),
		["X-Amz-Algorithm", algorithm],
		["X-Amz-Credential", `${accessKey}/${time.slice(0, 8)}/${place.region}/${place.service}/aws4_request`],
		["X-Amz-Date", time],
		["X-Amz-Expires", String(seconds)],
		["X-Amz-SignedHeaders", "host"],
	];
	if (token) query.push(["X-Amz-Security-Token", token]);
	const { signature } = sign({ ...request, query }, [], payload, time, place, secretKey);
	return `${encodeQuery(query)}&X-Amz-Signature=${signature}`;
}

/** The hash of a body without any bytes. */
export const emptyPayload = hashText(bytesToString(new Uint8Array()));
