import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import type { Host } from "../host.ts";
import { within } from "../timing.ts";
import { textOf } from "./answers.ts";
import { type AwsCredentials, hashBody, signHeaders } from "./signature.ts";

/** Finds the keys for services of Amazon that nobody has written down in a query: in the environment, in files, or from the machine. */

export interface CredentialsOptions {
	readonly fetch: typeof fetch;
	/** Without it there are no files and no environment, as in a browser. */
	readonly host: Pick<Host, "environment" | "files" | "fullPath"> | undefined;
	/** Looks at the environment and asks the machine. Otherwise only the file of the user counts. */
	readonly usesEnvironment: boolean;
	/** Keys are renewed so many seconds before they end; {@link usualWindow} if it is left out. */
	readonly window?: number | undefined;
	readonly log?: ((message: string) => void) | undefined;
}

export type CredentialsSource = () => Promise<AwsCredentials | undefined>;

/** A role that somebody takes on who has keys of his own. */
export interface AwsRole {
	/** Its whole name, `arn:aws:iam::…:role/…`. */
	readonly name: string;
	/** What Amazon calls this use of the role in its logs; `ProtonSession` if it is empty. */
	readonly session?: string | undefined;
	/** The region whose service gives the keys. Without it, it is the one for all regions. */
	readonly region?: string | undefined;
}

interface Found {
	readonly credentials: AwsCredentials;
	/** Milliseconds since 1970 from which on there have to be new ones. */
	readonly until: number;
}

/** Seconds. */
export const usualWindow = 120;
/** So long keys count that do not say when they end. */
const usualTime = 300_000;
/** Services on the machine itself answer at once, or there are none. */
const localTimeout = 1000;
const remoteTimeout = 30_000;

interface Answer {
	readonly status: number;
	readonly text: string;
}

/** Keys, and when they end; without the keys there is nothing. */
function foundKeys(accessKey = "", secretKey = "", token = "", expiration = "", window = usualWindow): Found | undefined {
	if (!accessKey || !secretKey) return undefined;
	const end = Date.parse(expiration);
	return {
		credentials: { accessKey, secretKey, token: token || undefined },
		until: Number.isNaN(end) ? Date.now() + usualTime : end - window * 1000,
	};
}

function fromJson(text: string, window: number | undefined): Found | undefined {
	let answer: Partial<Record<string, string>>;
	try {
		answer = JSON.parse(text);
	} catch {
		return undefined;
	}
	return foundKeys(answer.AccessKeyId, answer.SecretAccessKey, answer.Token, answer.Expiration, window);
}

/** The sections of a file such as `~/.aws/credentials`. */
export function parseProfiles(text: string): Map<string, Map<string, string>> {
	const profiles = new Map<string, Map<string, string>>();
	let current: Map<string, string> | undefined;
	for (const line of text.split(/\r?\n/)) {
		const plain = line.trim();
		const section = /^\[\s*(?:profile\s+)?([^\]]*?)\s*\]/.exec(plain);
		if (section) {
			current = profiles.get(section[1]!) ?? new Map();
			profiles.set(section[1]!, current);
		} else if (current && !/^[#;]/.test(plain) && plain.includes("=")) {
			const at = plain.indexOf("=");
			current.set(plain.slice(0, at).trim(), plain.slice(at + 1).trim());
		}
	}
	return profiles;
}

/** Looks for keys in all places where they can be. */
class Search {
	readonly #options: CredentialsOptions;

	constructor(options: CredentialsOptions) {
		this.#options = options;
	}

	#variable(name: string): string {
		return this.#options.host?.environment[name] ?? "";
	}

	#file(path: string): string | undefined {
		const { host } = this.#options;
		if (!host || path === "") return undefined;
		const full = host.fullPath(path);
		return host.files.exists(full) ? bytesToString(host.files.read(full)) : undefined;
	}

	/** A section of a file in the folder of the user. */
	#profile(variable: string, name: string): ReadonlyMap<string, string> {
		const path = this.#variable(variable) || `${this.#variable("HOME")}/.aws/${name}`;
		const profile = this.#variable("AWS_PROFILE") || this.#variable("AWS_DEFAULT_PROFILE") || "default";
		return parseProfiles(this.#file(path) ?? "").get(profile) ?? new Map();
	}

	async #ask(url: string, init: RequestInit = {}, timeout = localTimeout): Promise<Answer | undefined> {
		const stop = new AbortController();
		try {
			const work = async (): Promise<Answer> => {
				const answer = await this.#options.fetch(url, { ...init, signal: stop.signal });
				return { status: answer.status, text: bytesToString(new Uint8Array(await answer.arrayBuffer())) };
			};
			return await within(work(), timeout, () => new Error("Timeout"));
		} catch (error) {
			stop.abort();
			this.#options.log?.(`No answer from ${new URL(url).host}: ${(error as Error).message}`);
			return undefined;
		}
	}

	async run(): Promise<Found | undefined> {
		if (this.#options.usesEnvironment) {
			const found = (await this.#fromToken()) ?? this.#fromVariables() ?? (await this.#fromMachine());
			if (found) return found;
		}
		return this.#fromFile();
	}

	/** A token that some other service has given to this program is exchanged for keys. */
	async #fromToken(): Promise<Found | undefined> {
		let role = this.#variable("AWS_ROLE_ARN");
		let tokenFile = this.#variable("AWS_WEB_IDENTITY_TOKEN_FILE");
		let session = this.#variable("AWS_ROLE_SESSION_NAME");
		let region = this.#variable("AWS_DEFAULT_REGION");
		if (!role || !tokenFile || !region) {
			const profile = this.#profile("AWS_CONFIG_FILE", "config");
			region ||= profile.get("region") ?? "";
			if (!role || !tokenFile) {
				role = profile.get("role_arn") ?? "";
				tokenFile = profile.get("web_identity_token_file") ?? "";
				session = profile.get("role_session_name") ?? "";
			}
		}
		const token = role && this.#file(tokenFile);
		if (!token) return undefined;
		return this.#askForRole(region || "us-east-1", {
			Action: "AssumeRoleWithWebIdentity",
			RoleSessionName: session || crypto.randomUUID(),
			RoleArn: role,
			WebIdentityToken: token,
		});
	}

	/** The keys of a role, for somebody who has the keys `own`. */
	async fromRole({ name, session, region = "" }: AwsRole, own: AwsCredentials): Promise<Found | undefined> {
		return this.#askForRole(region, { Action: "AssumeRole", RoleArn: name, RoleSessionName: session || "ProtonSession" }, own);
	}

	/** Asks the service that gives keys for some time (STS). `signer` has the keys for the signature, if there is to be one. */
	async #askForRole(region: string, parameters: Record<string, string>, signer?: AwsCredentials): Promise<Found | undefined> {
		const domain = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
		const url = new URL(this.#variable("AWS_ENDPOINT_URL_STS") || `https://sts.${region ? `${region}.` : ""}${domain}/`);
		const body = new URLSearchParams({ ...parameters, Version: "2011-06-15" }).toString();
		const headers: [string, string][] = [["content-type", "application/x-www-form-urlencoded;charset=UTF-8"]];
		if (signer) {
			const request = { method: "POST", host: url.host, path: url.pathname, query: [] };
			const hash = await hashBody(stringToBytes(body));
			headers.push(...signHeaders(request, headers, hash, signer, { region: region || "us-east-1", service: "sts" }));
		}
		const answer = await this.#ask(url.href, { method: "POST", headers, body }, remoteTimeout);
		if (!answer) return undefined;
		const [accessKey, secretKey, token, expiration, message] = [
			"AccessKeyId",
			"SecretAccessKey",
			"SessionToken",
			"Expiration",
			"Message",
		].map((name) => textOf(answer.text, name));
		const keys = foundKeys(accessKey, secretKey, token, expiration, this.#options.window);
		if (!keys) this.#options.log?.(`Failed to get credentials using ${parameters.Action}. Error: ${message ?? `HTTP ${answer.status}`}`);
		return keys;
	}

	#fromVariables(): Found | undefined {
		const names = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
		return foundKeys(...names.map((name) => this.#variable(name)));
	}

	async #fromMachine(): Promise<Found | undefined> {
		const path = this.#variable("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI");
		if (path) return this.#fromContainer(`http://169.254.170.2${path}`, "");
		const url = this.#variable("AWS_CONTAINER_CREDENTIALS_FULL_URI");
		if (url) {
			const file = this.#file(this.#variable("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE"));
			return this.#fromContainer(url, file?.trim() || this.#variable("AWS_CONTAINER_AUTHORIZATION_TOKEN"));
		}
		if (this.#variable("AWS_EC2_METADATA_DISABLED").toLowerCase() === "true") return undefined;
		return this.#fromInstance();
	}

	async #fromContainer(url: string, token: string): Promise<Found | undefined> {
		const answer = await this.#ask(url, token ? { headers: { authorization: token } } : {});
		return answer?.status === 200 ? fromJson(answer.text, this.#options.window) : undefined;
	}

	/** A virtual machine knows the role that it has. */
	async #fromInstance(): Promise<Found | undefined> {
		const mode = this.#variable("AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE").toLowerCase();
		const usual = mode === "ipv6" ? "http://[fd00:ec2::254]" : "http://169.254.169.254";
		const endpoint = (this.#variable("AWS_EC2_METADATA_SERVICE_ENDPOINT") || usual).replace(/\/$/, "");
		const asked = await this.#ask(`${endpoint}/latest/api/token`, {
			method: "PUT",
			headers: { "x-aws-ec2-metadata-token-ttl-seconds": "21600" },
		});
		if (!asked || asked.status === 400) return undefined;
		const token = asked.status === 200 ? asked.text.trim() : "";
		const init: RequestInit = token ? { headers: { "x-aws-ec2-metadata-token": token } } : {};
		const place = `${endpoint}/latest/meta-data/iam/security-credentials`;
		const roles = await this.#ask(place, init);
		const role = roles?.status === 200 ? roles.text.trim().split("\n")[0] : undefined;
		if (!role) return undefined;
		const answer = await this.#ask(`${place}/${role}`, init);
		return answer?.status === 200 ? fromJson(answer.text, this.#options.window) : undefined;
	}

	#fromFile(): Found | undefined {
		const profile = this.#profile("AWS_SHARED_CREDENTIALS_FILE", "credentials");
		const names = ["aws_access_key_id", "aws_secret_access_key", "aws_session_token"];
		return foundKeys(...names.map((name) => profile.get(name)));
	}
}

/** Asks only once at a time, and again when what it got is about to end. */
export function remembered<Value>(ask: () => Promise<{ readonly value: Value; readonly until: number }>): () => Promise<Value> {
	let known: { readonly value: Value; readonly until: number } | undefined;
	let asking: Promise<Value> | undefined;
	return async () => {
		if (known && Date.now() < known.until) return known.value;
		asking ??= ask()
			.then((found) => {
				known = found;
				return found.value;
			})
			.finally(() => {
				asking = undefined;
			});
		return asking;
	};
}

/** Without any keys, it is soon tried again. */
const sourceOf = (search: () => Promise<Found | undefined>): CredentialsSource =>
	remembered(async () => {
		const found = await search();
		return { value: found?.credentials, until: found?.until ?? Date.now() + 5000 };
	});

/** Keys from wherever there are some. */
export function awsCredentials(options: CredentialsOptions): CredentialsSource {
	const search = new Search(options);
	return sourceOf(() => search.run());
}

/** Who has taken on which role, for all that ask in the same way. The one that was not used for the longest time comes first. */
const roles = new WeakMap<typeof fetch, Map<string, CredentialsSource>>();
const MOST_ROLES = 100;

/**
 * The keys that somebody with the keys `own` gets for a role. They count for as long as Amazon says, usually an hour, and all that use the
 * role with the same keys share them.
 */
export function roleCredentials(
	own: AwsCredentials | CredentialsSource,
	role: AwsRole,
	options: Omit<CredentialsOptions, "usesEnvironment">,
): CredentialsSource {
	const search = new Search({ ...options, usesEnvironment: true });
	const ownNow = typeof own === "function" ? own : async () => own;
	const ask = async (): Promise<Found | undefined> => {
		const keys = await ownNow();
		if (keys) return search.fromRole(role, keys);
		options.log?.(`There are no keys to take on the role ${role.name} with`);
		return undefined;
	};
	let source: CredentialsSource | undefined;
	return async () => {
		if (!source) {
			const all = roles.get(options.fetch) ?? new Map<string, CredentialsSource>();
			roles.set(options.fetch, all);
			const key = JSON.stringify([role.name, role.session, role.region, await ownNow()]);
			source = all.get(key) ?? sourceOf(ask);
			all.delete(key);
			all.set(key, source);
			for (const old of all.keys()) if (all.size > MOST_ROLES) all.delete(old);
		}
		return source();
	};
}

export interface GoogleOptions {
	readonly fetch: typeof fetch;
	/** `default` if it is empty. */
	readonly account?: string;
	/** Name of the host that knows the token. */
	readonly service?: string;
	readonly path?: string;
	/** What the token is called in errors. */
	readonly kind?: string;
}

/** The value of `Authorization` for a machine at Google, which has a token instead of keys. */
export function googleAuthorization({ fetch, account, service, path, kind }: GoogleOptions): () => Promise<string> {
	const place = `${path || "computeMetadata/v1/instance/service-accounts"}/${account || "default"}/token`;
	const url = `http://${service || "metadata.google.internal"}/${place}`;
	const wrong = (message: string): DbError => new DbError("AUTHENTICATION_FAILED", message);
	return remembered(async () => {
		const answer = await fetch(url, { headers: { "metadata-flavor": "Google" } });
		if (answer.status !== 200) throw wrong(`Failed to request ${kind ?? "bearer"} token: ${answer.statusText}`);
		const given = (await answer.json()) as Partial<Record<string, string | number>>;
		const structure = "Unexpected structure of response.";
		if (["access_token", "expires_in", "token_type"].some((name) => given[name] === undefined)) {
			throw wrong(`${structure} Response should have fields: 'access_token', 'expires_in', 'token_type'`);
		}
		if (given.token_type !== "Bearer") throw wrong(`${structure} Expected Bearer token, got ${given.token_type}`);
		return { value: `Bearer ${given.access_token}`, until: Date.now() + Number(given.expires_in) * 1000 };
	});
}
