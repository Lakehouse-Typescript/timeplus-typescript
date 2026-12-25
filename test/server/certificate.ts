import { generateKeyPairSync, randomBytes, sign } from "node:crypto";

/** Makes certificates for tests, so that none have to be kept. */

/** An element of DER: what it is, how long it is, and what is in it. */
function der(tag: number, ...parts: Uint8Array[]): Buffer {
	const body = Buffer.concat(parts);
	const length = body.length < 128 ? [body.length] : [0x82, body.length >> 8, body.length & 255];
	return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const sequence = (...parts: Uint8Array[]): Buffer => der(0x30, ...parts);
const ecdsaWithSha256 = sequence(der(0x06, Buffer.from("2a8648ce3d040302", "hex")));
const time = (date: Date): Buffer => der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`));

/** A key and a certificate that it has signed itself, good for a day before and after now. */
export function selfSigned(name: string): { key: string; certificate: string } {
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const commonName = sequence(der(0x31, sequence(der(0x06, Buffer.from("550403", "hex")), der(0x0c, Buffer.from(name)))));
	const day = 86_400_000;
	const facts = sequence(
		der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)])),
		ecdsaWithSha256,
		commonName,
		sequence(time(new Date(Date.now() - day)), time(new Date(Date.now() + day))),
		commonName,
		publicKey.export({ type: "spki", format: "der" }),
	);
	const signature = der(0x03, Buffer.from([0]), sign("sha256", facts, privateKey));
	const text = sequence(facts, ecdsaWithSha256, signature)
		.toString("base64")
		.replace(/.{64}(?=.)/g, "$&\n");
	return {
		key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		certificate: `-----BEGIN CERTIFICATE-----\n${text}\n-----END CERTIFICATE-----\n`,
	};
}
