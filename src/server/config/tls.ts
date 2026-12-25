import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getCACertificates, type SecureContextOptions } from "node:tls";
import { DbError, SystemError } from "../../common/errors.ts";
import { type Host, isOwnMachine, type TlsOptions as OutgoingTls } from "../../connectors/host.ts";
import { nodeFetch } from "../../connectors/node-host.ts";
import type { PatientFetch } from "../../connectors/patient-fetch.ts";
import { Configuration, newNode } from "./node.ts";

/** Reads how connections are encrypted: the elements `openSSL.server` and `openSSL.client` of a configuration. */

const verifications = ["none", "relaxed", "strict", "once"] as const;
/**
 * Whether the other side has to show a certificate: `none` does not look at it, `strict` wants one, and the others look at it if there
 * is one.
 */
export type Verification = (typeof verifications)[number];

/** What becomes of a connection if the certificate of the other side is not good; `ask` leaves it to the person before the terminal. */
export type OnBadCertificate = "accept" | "reject" | "ask";

export interface TlsOptions {
	readonly context: SecureContextOptions;
	readonly verification: Verification;
	readonly onBadCertificate: OnBadCertificate;
	/** Whether the certificate of a server has to be for the name by which it was called. Proton does so only if it is told to. */
	readonly checksName: boolean;
}

const handlers: Readonly<Record<string, OnBadCertificate>> = {
	AcceptCertificateHandler: "accept",
	RejectCertificateHandler: "reject",
	ConsoleCertificateHandler: "ask",
};

const usualCiphers = "ALL:!ADH:!LOW:!EXP:!MD5:!3DES:@STRENGTH";

const failure = (message: string): DbError => new DbError("POCO_EXCEPTION", `SSL context exception: ${message}`);

function read(what: string, path: string): Buffer {
	try {
		return readFileSync(path);
	} catch (error) {
		throw failure(`Error loading ${what} from file ${path}: ${(error as Error).message}`);
	}
}

/** Certificates of those that may sign others. */
function readAuthorities(config: Configuration): (string | Buffer)[] {
	const place = config.string("caConfig");
	if (place === "") return [];
	const found = statSync(place, { throwIfNoEntry: false });
	if (!found) throw new SystemError(2, `File not found: ${place}`);
	return [read("certificates", found.isDirectory() ? join(place, "ca-certificates.crt") : place)];
}

/** Protocols older than TLS 1.2 are never spoken, so only these make a difference. */
function versions(config: Configuration): Pick<SecureContextOptions, "minVersion" | "maxVersion"> {
	if (config.bool("requireTLSv1_2")) return { minVersion: "TLSv1.2", maxVersion: "TLSv1.2" };
	const disabled = config.string("disableProtocols").split(/[;,]/);
	return { minVersion: disabled.some((name) => name.trim() === "tlsv1_2") ? "TLSv1.3" : "TLSv1.2" };
}

/** Reads what the configuration says for our side of the connections. */
export function readTls(whole: Configuration, side: "server" | "client"): TlsOptions {
	const config = whole.section(`openSSL.${side}`) ?? new Configuration(newNode(side));
	const keyFile = config.string("privateKeyFile");
	const certificateFile = config.string("certificateFile", keyFile);
	if (side === "server" && certificateFile === "") throw failure("Configuration error: no certificate file has been specified");
	const mode = config.string("verificationMode", "relaxed").toLowerCase();
	const verification = verifications.find((name) => name === mode);
	if (!verification) throw failure(`Invalid verification mode: ${mode}`);
	const passphrase = config.string("privateKeyPassphraseHandler.options.password");
	const dhFile = config.string("dhParamsFile");
	const curve = config.string("ecdhCurve");
	const authorities = readAuthorities(config);
	if (verification !== "none" && config.bool("loadDefaultCAFile", true)) authorities.push(...getCACertificates("system"));
	return {
		context: {
			...(keyFile !== "" && { key: read("private key", keyFile) }),
			...(certificateFile !== "" && { cert: read("certificate", certificateFile) }),
			...(passphrase !== "" && { passphrase }),
			...(verification !== "none" && { ca: authorities }),
			...(dhFile !== "" && { dhparam: read("Diffie-Hellman parameters", dhFile) }),
			...(curve !== "" && { ecdhCurve: curve }),
			...versions(config),
			ciphers: config.string("cipherList", usualCiphers),
			honorCipherOrder: config.bool("preferServerCiphers"),
		},
		verification,
		onBadCertificate: handlers[config.string("invalidCertificateHandler.name", "ConsoleCertificateHandler")] ?? "reject",
		checksName: config.bool("extendedVerification", true),
	};
}

/** What `openSSL.client` says about connections to other systems. The name in the certificate of this machine matters only if it is strict. */
export function outgoingTls(config: Configuration, server = ""): OutgoingTls {
	const { context, verification, onBadCertificate, checksName } = readTls(config, "client");
	const text = (pem: SecureContextOptions["ca"]): string | undefined => pem && [pem].flat().map(String).join("\n");
	return {
		ca: text(context.ca),
		certificate: text(context.cert as SecureContextOptions["ca"]),
		key: text(context.key as SecureContextOptions["ca"]),
		keyPassword: context.passphrase,
		verifies: verification !== "none" && onBadCertificate !== "accept",
		checksName: checksName && (verification === "strict" || !isOwnMachine(server)),
	};
}

/** `fetch`, with the certificates that `openSSL.client` names. Their files are read with the first request. */
export function configuredFetch(config: Configuration, host: Host): PatientFetch {
	const client = config.section("openSSL.client");
	const isLoose = client?.string("verificationMode").toLowerCase() === "none";
	const accepts = client?.string("invalidCertificateHandler.name") === "AcceptCertificateHandler";
	if (!client || !(isLoose || accepts || client.has("caConfig") || client.has("certificateFile") || client.has("privateKeyFile")))
		return nodeFetch;
	let own: PatientFetch | undefined;
	return async (input, init) => {
		own ??= host.fetchWith(outgoingTls(config));
		return own(input, init);
	};
}
