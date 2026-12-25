import { DbError } from "../../common/errors.ts";
import { VERSION } from "../../common/version.ts";
import type { CredentialsSource } from "../s3/credentials.ts";
import { type AwsCredentials, emptyPayload, encodeQuery, presign } from "../s3/signature.ts";

/** Logs in to brokers at Amazon, which know users by their keys (IAM). */

const lifetime = 900;

/** An address with a signature that stands for a user, as text for `OAUTHBEARER`. */
export function signedToken(region: string, credentials: AwsCredentials, now = Date.now()): string {
	const host = `kafka.${region}.amazonaws.com`;
	const request = { method: "GET", host, path: "/", query: [["Action", "kafka-cluster:Connect"]] } as const;
	const query = presign(request, credentials, { region, service: "kafka-cluster" }, lifetime, { payload: emptyPayload, now });
	const url = `https://${host}/?${query}&${encodeQuery([["User-Agent", `proton/${VERSION}`]])}`;
	return btoa(url).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Gives a token that still counts for a while. */
export function tokenSource(region: string, credentials: CredentialsSource): () => Promise<string> {
	let known: { readonly token: string; readonly until: number } | undefined;
	return async () => {
		if (known && Date.now() < known.until) return known.token;
		const keys = await credentials();
		if (!keys) throw new DbError("AWS_ERROR", "No AWS credentials available");
		const now = Date.now();
		known = { token: signedToken(region, keys, now), until: now + lifetime * 800 };
		return known.token;
	};
}
