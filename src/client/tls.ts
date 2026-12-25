import { isIP, type Socket } from "node:net";
import { checkServerIdentity, connect, type TLSSocket } from "node:tls";
import { Configuration, newNode } from "../server/config/node.ts";
import { readTls, type TlsOptions } from "../server/config/tls.ts";

/** Encrypted connections to servers. */

/** What OpenSSL says of a certificate. Node.js tells only the names of the errors. */
const problems: Readonly<Record<string, string>> = {
	CERT_HAS_EXPIRED: "certificate has expired",
	CERT_NOT_YET_VALID: "certificate is not yet valid",
	CERT_REVOKED: "certificate revoked",
	CERT_UNTRUSTED: "certificate not trusted",
	DEPTH_ZERO_SELF_SIGNED_CERT: "self-signed certificate",
	ERR_TLS_CERT_ALTNAME_INVALID: "hostname mismatch",
	SELF_SIGNED_CERT_IN_CHAIN: "self-signed certificate in certificate chain",
	UNABLE_TO_GET_ISSUER_CERT: "unable to get issuer certificate",
	UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "unable to get local issuer certificate",
	UNABLE_TO_VERIFY_LEAF_SIGNATURE: "unable to verify the first certificate",
};

const isThisMachine = (host: string): boolean => /^(localhost|127\..*|::1)$/.test(host);

const nameText = (name: object): string =>
	Object.entries(name)
		.map(([key, value]) => `/${key}=${value}`)
		.join("");

function describe(socket: TLSSocket): string {
	const { issuer, subject } = socket.getPeerCertificate();
	const code = String(socket.authorizationError);
	return [
		"\nWARNING: Certificate verification failed",
		"----------------------------------------",
		`Issuer Name:  ${nameText(issuer)}`,
		`Subject Name: ${nameText(subject)}\n`,
		`The certificate yielded the error: ${problems[code] ?? code}\n`,
		"The error occurred in the certificate chain at position 0",
		"Accept the certificate (y,n)? ",
	].join("\n");
}

/** How a client encrypts its connections, as `openSSL.client` in its configuration says. */
export class ClientTls {
	readonly #options: TlsOptions;
	readonly #ask: ((question: string) => Promise<boolean>) | undefined;
	/** Certificates that somebody has said yes to. */
	readonly #accepted = new Set<string>();

	/** `ask` shows what is wrong with a certificate and hears whether to go on. Without it a bad certificate ends the connection. */
	constructor(config = new Configuration(newNode("config")), ask?: (question: string) => Promise<boolean>) {
		this.#options = readTls(config, "client");
		this.#ask = ask;
	}

	connect({ host, port }: { host: string; port: number }): TLSSocket {
		const { context, checksName } = this.#options;
		return connect({
			...context,
			host,
			port,
			servername: isIP(host) ? "" : host,
			rejectUnauthorized: false,
			checkServerIdentity: checksName && !isThisMachine(host) ? checkServerIdentity : () => undefined,
		});
	}

	/** Whether the server at the other end is one to talk to. */
	async trusts(socket: Socket): Promise<boolean> {
		const { verification, onBadCertificate } = this.#options;
		const secure = socket as TLSSocket;
		if (secure.authorized || verification === "none" || onBadCertificate === "accept") return true;
		if (onBadCertificate === "reject" || !this.#ask) return false;
		const certificate = secure.getPeerCertificate().fingerprint256;
		if (!this.#accepted.has(certificate) && (await this.#ask(describe(secure)))) this.#accepted.add(certificate);
		return this.#accepted.has(certificate);
	}
}
