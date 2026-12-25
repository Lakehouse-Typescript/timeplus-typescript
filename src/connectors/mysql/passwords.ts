import { stringToBytes } from "../../common/bstr.ts";
import { digest, sha1, sha256 } from "../../common/hash/digest.ts";

/** What MySQL gets instead of a password. Passwords and salts are byte strings. */

const xor = (a: Uint8Array, b: Uint8Array): Uint8Array => a.map((byte, i) => byte ^ b[i % b.length]!);

function join(a: Uint8Array, b: Uint8Array): Uint8Array {
	const both = new Uint8Array(a.length + b.length);
	both.set(a);
	both.set(b, a.length);
	return both;
}

/** `SHA1(password) ^ SHA1(salt + SHA1(SHA1(password)))` */
export function nativeAnswer(password: string, salt: string): Uint8Array {
	if (password === "") return new Uint8Array();
	const once = digest(sha1, stringToBytes(password));
	return xor(once, digest(sha1, join(stringToBytes(salt), digest(sha1, once))));
}

/** `SHA256(password) ^ SHA256(SHA256(SHA256(password)) + salt)` */
export function cachedAnswer(password: string, salt: string): Uint8Array {
	if (password === "") return new Uint8Array();
	const once = digest(sha256, stringToBytes(password));
	return xor(once, digest(sha256, join(digest(sha256, digest(sha256, once)), stringToBytes(salt))));
}

/** The password with a zero behind it, which only encrypted connections may carry. */
export const plainAnswer = (password: string): Uint8Array => stringToBytes(`${password}\0`);

/** The password for a server that has sent its public key, as text in PEM format. */
export async function encryptedAnswer(password: string, salt: string, pem: string): Promise<Uint8Array> {
	const der = stringToBytes(atob(pem.replace(/-----[^-]+-----|\s|\0/g, "")));
	const algorithm = { name: "RSA-OAEP", hash: "SHA-1" };
	const key = await crypto.subtle.importKey("spki", der as Uint8Array<ArrayBuffer>, algorithm, false, ["encrypt"]);
	const mixed = xor(plainAnswer(password), stringToBytes(salt));
	return new Uint8Array(await crypto.subtle.encrypt("RSA-OAEP", key, mixed as Uint8Array<ArrayBuffer>));
}
