import { bytesToString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import type { Host } from "../host.ts";
import { within } from "../timing.ts";
import { textOf } from "./answers.ts";
import type { AwsCredentials } from "./signature.ts";

/** Finds the keys for services of Amazon that nobody has written down in a query: in the environment, in files, or from the machine. */

export interface CredentialsOptions {
	readonly fetch: typeof fetch;
	/** Without it there are no files and no environment, as in a browser. */
	readonly host: Pick<Host, "environment" | "files" | "fullPath"> | undefined;
	/** Looks at the environment and asks the machine. Otherwise only the file of the user counts. */
	readonly usesEnvironment: boolean;
	readonly log?: ((message: string) => void) | undefined;
}

export type CredentialsSource = () => Promise<AwsCredentials | undefined>;

interface Found {
	readonly credentials: AwsCredentials;
	/** Milliseconds since 1970 from which on there have to be new ones. */
	readonly until: number;
}

/** Keys are renewed so long before they end. */
const margin = 120_000;
/** So long keys count that do not say when they end. */
const usualTime = 300_000;
/** Services on the machine itself answer at once, or there are none. */
const localTimeout = 1000;
const remoteTimeout = 30_000;

interface Answer {
	readonly status: number;
	readonly text: string;
}

const lifetime = (expiration: string | undefined): number => (Date.parse(expiration ?? "") || Date.now() + usualTime + margin) - margin;

function fromJson(text: string): Found | undefined {
	let answer: Partial<Record<string, string>>;
	try {
		answer = JSON.parse(text);
	} catch {
		return undefined;
	}
	const { AccessKeyId: accessKey, SecretAccessKey: secretKey, Token: token, Expiration: expiration } = answer;
	if (!accessKey || !secretKey) return undefined;
	return { credentials: { accessKey, secretKey, token: token || undefined }, until: lifetime(expiration) };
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
		const domain = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
		const answer = await this.#ask(
			`https://sts.${region || "us-east-1"}.${domain}/`,
			{
				method: "POST",
				body: new URLSearchParams({
					Action: "AssumeRoleWithWebIdentity",
					RoleSessionName: session || crypto.randomUUID(),
					RoleArn: role,
					WebIdentityToken: token,
					Version: "2011-06-15",
				}),
			},
			remoteTimeout,
		);
		const [accessKey, secretKey] = ["AccessKeyId", "SecretAccessKey"].map((name) => textOf(answer?.text ?? "", name));
		if (!answer || !accessKey || !secretKey) return undefined;
		const credentials = { accessKey, secretKey, token: textOf(answer.text, "SessionToken") || undefined };
		return { credentials, until: lifetime(textOf(answer.text, "Expiration")) };
	}

	#fromVariables(): Found | undefined {
		const [accessKey, secretKey] = [this.#variable("AWS_ACCESS_KEY_ID"), this.#variable("AWS_SECRET_ACCESS_KEY")];
		if (!accessKey || !secretKey) return undefined;
		return { credentials: { accessKey, secretKey, token: this.#variable("AWS_SESSION_TOKEN") || undefined }, until: lifetime(undefined) };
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
		return answer?.status === 200 ? fromJson(answer.text) : undefined;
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
		return answer?.status === 200 ? fromJson(answer.text) : undefined;
	}

	#fromFile(): Found | undefined {
		const profile = this.#profile("AWS_SHARED_CREDENTIALS_FILE", "credentials");
		const [accessKey, secretKey] = [profile.get("aws_access_key_id"), profile.get("aws_secret_access_key")];
		if (!accessKey || !secretKey) return undefined;
		return { credentials: { accessKey, secretKey, token: profile.get("aws_session_token") || undefined }, until: lifetime(undefined) };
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

/** Keys from wherever there are some. Without any, it is soon tried again. */
export function awsCredentials(options: CredentialsOptions): CredentialsSource {
	const search = new Search(options);
	return remembered(async () => {
		const found = await search.run();
		return { value: found?.credentials, until: found?.until ?? Date.now() + 5000 };
	});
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
