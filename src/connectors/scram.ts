import { bytesToString, encodeUtf8, stringToBytes } from "../common/bstr.ts";
import { type Digest, digest, hmac, sha1, sha256, sha512 } from "../common/hash/digest.ts";

/** Logging in with SCRAM (RFC 5802): the password never goes over the wire. Used by Kafka, PostgreSQL and MongoDB. */

const digests = { "SHA-1": sha1, "SHA-256": sha256, "SHA-512": sha512 } as const;

export type ScramDigest = keyof typeof digests;

/** The password hashed many times, so that guessing takes long. */
async function salted(name: ScramDigest, password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey("raw", stringToBytes(password) as Uint8Array<ArrayBuffer>, "PBKDF2", false, ["deriveBits"]);
	const parameters = { name: "PBKDF2", hash: name, salt: salt as Uint8Array<ArrayBuffer>, iterations };
	return new Uint8Array(await crypto.subtle.deriveBits(parameters, key, digests[name].size * 8));
}

const xor = (a: Uint8Array, b: Uint8Array): Uint8Array => a.map((byte, i) => byte ^ b[i]!);
export const toBase64 = (bytes: Uint8Array): string => btoa(bytesToString(bytes));

function partsOf(message: string): ReadonlyMap<string, string> {
	return new Map(message.split(",").map((part) => [part.slice(0, 1), part.slice(2)]));
}

export class ScramLogin {
	readonly #name: ScramDigest;
	readonly #kind: Digest;
	readonly #password: string;
	readonly #nonce: string;
	readonly #first: string;
	#signature: string | undefined;

	/** `password` is a byte string. */
	constructor(name: ScramDigest, user: string, password: string, nonce = toBase64(crypto.getRandomValues(new Uint8Array(24)))) {
		this.#name = name;
		this.#kind = digests[name];
		this.#password = password;
		this.#nonce = nonce;
		this.#first = `n=${encodeUtf8(user).replaceAll("=", "=3D").replaceAll(",", "=2C")},r=${nonce}`;
	}

	/** What the client says first. */
	get first(): string {
		return `n,,${this.#first}`;
	}

	/** The proof that the client knows the password. */
	async answer(challenge: string): Promise<string> {
		const parts = partsOf(challenge);
		const [nonce = "", salt = "", iterations = "0"] = [parts.get("r"), parts.get("s"), parts.get("i")];
		if (!nonce.startsWith(this.#nonce)) throw new Error("The server has not sent the nonce of the client back");
		const kind = this.#kind;
		const key = await salted(this.#name, this.#password, stringToBytes(atob(salt)), Number(iterations));
		const clientKey = hmac(kind, key, stringToBytes("Client Key"));
		const withoutProof = `c=biws,r=${nonce}`;
		const all = stringToBytes(`${this.#first},${challenge},${withoutProof}`);
		const proof = xor(clientKey, hmac(kind, digest(kind, clientKey), all));
		this.#signature = toBase64(hmac(kind, hmac(kind, key, stringToBytes("Server Key")), all));
		return `${withoutProof},p=${toBase64(proof)}`;
	}

	/** Throws if the server does not know the password itself. */
	check(final: string): void {
		const parts = partsOf(final);
		if (parts.has("e")) throw new Error(parts.get("e"));
		if (parts.get("v") !== this.#signature) throw new Error("The signature of the server is wrong");
	}
}
