import { stringToBytes } from "../common/bstr.ts";
import { digest, sha1, sha256 } from "../common/hash/digest.ts";
import type { Authentication } from "../parser/ast.ts";

/** Checks who somebody is. */

export type Credentials =
	| { readonly kind: "password"; readonly password: string }
	/** `Authorization: Bearer` */
	| { readonly kind: "token"; readonly token: string };

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join("");

/** Takes as long for texts that differ in the first character as for those that differ in the last. */
function isSame(a: string, b: string): boolean {
	let difference = a.length ^ b.length;
	for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i % Math.max(b.length, 1));
	return difference === 0;
}

export function isRightPassword({ type, password = "", hash = "" }: Authentication, credentials: Credentials): boolean {
	if (type === "no_password") return credentials.kind === "password";
	if (credentials.kind !== "password") return false;
	const given = stringToBytes(credentials.password);
	switch (type) {
		case "plaintext_password":
			// Hashes, so that the time does not tell how long the password is.
			return isSame(hex(digest(sha256, given)), hex(digest(sha256, stringToBytes(password))));
		case "sha256_password":
			return isSame(hex(digest(sha256, given)), hash);
		case "double_sha1_password":
			return isSame(hex(digest(sha1, digest(sha1, given))), hash);
		default:
			// Checked by servers that we cannot ask.
			return false;
	}
}
