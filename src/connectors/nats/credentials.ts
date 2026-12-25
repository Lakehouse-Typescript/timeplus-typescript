import { bytesToString } from "../../common/bstr.ts";
import { NatsError } from "./errors.ts";

/** Logging in with a key (NKEY): the server sends some text, and the client signs it with Ed25519. */

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const seedPrefix = 18 << 3;

function decodeBase32(text: string): Uint8Array | undefined {
	const bytes = new Uint8Array((text.length * 5) >> 3);
	let [bits, held, at] = [0, 0, 0];
	for (const letter of text) {
		const value = alphabet.indexOf(letter);
		if (value < 0) return undefined;
		held = ((held << 5) | value) & 0xffff;
		bits += 5;
		if (bits < 8) continue;
		bits -= 8;
		bytes[at++] = held >>> bits;
	}
	return bytes;
}

function encodeBase32(bytes: Uint8Array): string {
	let [text, bits, held] = ["", 0, 0];
	for (const byte of bytes) {
		held = ((held << 8) | byte) & 0xffff;
		bits += 8;
		for (; bits >= 5; bits -= 5) text += alphabet[(held >>> (bits - 5)) & 31];
	}
	return bits > 0 ? text + alphabet[(held << (5 - bits)) & 31] : text;
}

/** CRC-16 with the polynomial of XMODEM. */
function checksum(bytes: Uint8Array): number {
	let sum = 0;
	for (const byte of bytes) {
		sum ^= byte << 8;
		for (let bit = 0; bit < 8; bit++) sum = (sum & 0x8000 ? (sum << 1) ^ 0x1021 : sum << 1) & 0xffff;
	}
	return sum;
}

const base64 = (bytes: Uint8Array): string => btoa(bytesToString(bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** What stands before the 32 bytes of a private key in PKCS #8. */
const keyHeader = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];

type SigningKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export class NatsKey {
	readonly #key: SigningKey;
	/** The key that the server knows, as it is written. */
	readonly publicKey: string;

	private constructor(key: SigningKey, publicKey: string) {
		this.#key = key;
		this.publicKey = publicKey;
	}

	/** Reads a key such as `SUAB…`. */
	static async from(seed: string): Promise<NatsKey> {
		const wrong = (what: string): never => {
			throw new NatsError("Error", what);
		};
		const raw = decodeBase32(seed.trim()) ?? wrong("invalid encoded key");
		if (raw.length < 36) wrong("invalid encoded key");
		if (checksum(raw.subarray(0, raw.length - 2)) !== (raw[raw.length - 2]! | (raw[raw.length - 1]! << 8))) wrong("invalid checksum");
		if ((raw[0]! & 248) !== seedPrefix) wrong("not a seed");
		const prefix = ((raw[0]! & 7) << 5) | (raw[1]! >> 3);
		const bytes = Uint8Array.from([...keyHeader, ...raw.subarray(2, 34)]);
		const key = await crypto.subtle.importKey("pkcs8", bytes, "Ed25519", true, ["sign"]);
		const { x = "" } = await crypto.subtle.exportKey("jwk", key);
		const point = Uint8Array.from(atob(x.replaceAll("-", "+").replaceAll("_", "/")), (letter) => letter.charCodeAt(0));
		const own = Uint8Array.from([prefix, ...point]);
		const sum = checksum(own);
		return new NatsKey(key, encodeBase32(Uint8Array.from([...own, sum & 255, sum >>> 8])));
	}

	async sign(text: string): Promise<string> {
		return base64(new Uint8Array(await crypto.subtle.sign("Ed25519", this.#key, new TextEncoder().encode(text))));
	}
}

/** The token and the key in a file with credentials, each between two lines with dashes. */
export function readCredentials(text: string): { readonly jwt: string; readonly seed: string } {
	const found = [...text.matchAll(/^\s*-{3,}[^\n]*-{3,}\s*\n([^\n]+)\n\s*-{3,}[^\n]*-{3,}/gm)].map(([, line = ""]) => line.trim());
	const [jwt = text.trim(), seed = /^[ \t]*(SU\S*)/m.exec(text)?.[1]] = found;
	if (seed === undefined) throw new NatsError("Error", "no nkey user seed found");
	return { jwt, seed };
}
