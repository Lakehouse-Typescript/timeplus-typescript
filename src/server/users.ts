import { createHash, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import { networkInterfaces } from "node:os";
import { encodeUtf8, stringToBytes } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { Configuration } from "./config/node.ts";
import type { Credentials } from "./core.ts";

/** The users of a configuration, with their passwords, addresses, profiles and databases. */

type Password =
	| { readonly kind: "none" }
	| { readonly kind: "plain" | "sha256" | "double_sha1"; readonly value: string }
	/** Checked by somebody we cannot ask. */
	| { readonly kind: "other" };

/** Addresses that a user may come from. */
class Networks {
	readonly #list = new BlockList();
	readonly #names: string[] = [];
	readonly #patterns: RegExp[] = [];
	#isAny = false;

	addIp(text: string): void {
		const [address = "", mask] = text.split("/");
		const family = isIPv4(address) ? "ipv4" : "ipv6";
		if (family === "ipv6" && !isIPv6(address)) throw new DbError("BAD_ARGUMENTS", `Invalid address: ${text}`);
		const bits = mask === undefined ? (family === "ipv4" ? 32 : 128) : isIPv4(mask) ? maskBits(mask) : Number(mask);
		if (bits === 0) this.#isAny = true;
		else this.#list.addSubnet(address, bits, family);
	}

	addName(name: string): void {
		this.#names.push(name);
	}

	addPattern(pattern: string): void {
		this.#patterns.push(new RegExp(`^(?:${pattern})$`));
	}

	async has(from: string): Promise<boolean> {
		if (this.#isAny) return true;
		const address = from.replace(/^::ffff:(?=\d+\.)/i, "");
		if (address === "") return false;
		const isListed = (one: string): boolean => this.#list.check(one, isIPv4(one) ? "ipv4" : "ipv6");
		if (isListed(address)) return true;
		// A host has many addresses, and whoever may come from one of its own may come from any.
		if (isOwn(address) && ["127.0.0.1", "::1"].some(isListed)) return true;
		for (const name of this.#names) {
			const found = await lookup(name, { all: true }).catch(() => []);
			if (found.some((one) => one.address === address)) return true;
		}
		if (this.#patterns.length === 0) return false;
		const { reverse } = await import("node:dns/promises");
		const names = await reverse(address).catch((): string[] => []);
		return names.some((name) => this.#patterns.some((pattern) => pattern.test(name)));
	}
}

const maskBits = (mask: string): number =>
	mask
		.split(".")
		.map((part) => Number(part).toString(2).replaceAll("0", "").length)
		.reduce((sum, bits) => sum + bits, 0);

function isOwn(address: string): boolean {
	return Object.values(networkInterfaces()).some((all) => all?.some((one) => one.address === address));
}

export interface User {
	readonly name: string;
	readonly password: Password;
	readonly networks: Networks | undefined;
	readonly profile: string | undefined;
	readonly quota: string | undefined;
	/** The only databases that the user may use; all if there is no list. */
	readonly databases: ReadonlySet<string> | undefined;
	/** May make users and give rights. */
	readonly managesAccess: boolean;
	readonly defaultDatabase: string;
}

const passwordKinds = [
	["no_password", "none"],
	["password", "plain"],
	["password_sha256_hex", "sha256"],
	["password_double_sha1_hex", "double_sha1"],
	["ldap", "other"],
	["kerberos", "other"],
] as const;

function readPassword(config: Configuration, name: string): Password {
	const given = passwordKinds.filter(([key]) => config.has(`users.${name}.${key}`));
	if (given.length > 1) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`More than one field of 'password', 'password_sha256_hex', 'password_double_sha1_hex', 'no_password', 'ldap', 'kerberos', 'ssl_certificates' are used to specify authentication info for user ${name}. Must be only one of them.`,
		);
	}
	const [first] = given;
	if (!first) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`Either 'password' or 'password_sha256_hex' or 'password_double_sha1_hex' or 'no_password' or 'ldap' or 'kerberos' or 'ssl_certificates' must be specified for user ${name}.`,
		);
	}
	const [key, kind] = first;
	if (kind === "none" || kind === "other") return { kind };
	const value = config.string(`users.${name}.${key}`);
	return { kind, value: kind === "plain" ? encodeUtf8(value) : value.toLowerCase() };
}

function readNetworks(config: Configuration, name: string): Networks | undefined {
	const elements = config.keys(`users.${name}`).filter((key) => /^networks(\[|$)/.test(key));
	if (elements.length === 0) return undefined;
	const networks = new Networks();
	// Only the first of several elements counts.
	const path = `users.${name}.networks`;
	for (const key of config.keys(path)) {
		const value = config.string(`${path}.${key}`);
		if (key.startsWith("ip")) networks.addIp(value);
		else if (key.startsWith("host_regexp")) networks.addPattern(value);
		else if (key.startsWith("host")) networks.addName(value);
		else throw new DbError("UNKNOWN_ADDRESS_PATTERN_TYPE", `Unknown address pattern type: ${key}`);
	}
	return networks;
}

function readUser(config: Configuration, name: string): User {
	const path = `users.${name}`;
	const databases = config.has(`${path}.allow_databases`)
		? new Set(config.keys(`${path}.allow_databases`).map((key) => encodeUtf8(config.string(`${path}.allow_databases.${key}`))))
		: undefined;
	return {
		name: encodeUtf8(name),
		password: readPassword(config, name),
		networks: readNetworks(config, name),
		profile: config.get(`${path}.profile`),
		quota: config.get(`${path}.quota`),
		databases,
		managesAccess: config.bool(`${path}.access_management`),
		defaultDatabase: encodeUtf8(config.string(`${path}.default_database`)),
	};
}

const digest = (kind: "sha256" | "sha1", data: Uint8Array): Buffer => createHash(kind).update(data).digest();

function isSame(a: Uint8Array, b: Uint8Array): boolean {
	// Hashes first, so that the time does not tell how long the password is.
	return timingSafeEqual(digest("sha256", a), digest("sha256", b));
}

function matches(wanted: Password, given: string): boolean {
	const bytes = stringToBytes(given);
	switch (wanted.kind) {
		case "none":
			return true;
		case "plain":
			return isSame(bytes, stringToBytes(wanted.value));
		case "sha256":
			return isSame(digest("sha256", bytes), Buffer.from(wanted.value, "hex"));
		case "double_sha1":
			return isSame(digest("sha1", digest("sha1", bytes)), Buffer.from(wanted.value, "hex"));
		case "other":
			return false;
	}
}

/** All that a users file says. */
export class Users {
	readonly #users = new Map<string, User>();
	readonly #config: Configuration;
	readonly #defaultProfile: string;

	constructor(config: Configuration, defaultProfile = "default") {
		this.#config = config;
		this.#defaultProfile = defaultProfile;
		for (const name of config.keys("users")) {
			try {
				const user = readUser(config, name);
				this.#users.set(user.name, user);
			} catch (error) {
				throw error instanceof DbError ? error.addMessage(`while parsing user '${name}' in users configuration file`) : error;
			}
		}
	}

	get(name: string): User | undefined {
		return this.#users.get(name);
	}

	/** The user, if name, password and address are right. `log` hears why they are not, the client does not. */
	async authenticate(name: string, credentials: Credentials, address: string, log: (reason: string) => void): Promise<User> {
		const user = this.#users.get(name);
		let reason: string;
		if (!user) reason = `There is no user \`${name}\` in user directories`;
		else if (user.networks && !(await user.networks.has(address))) reason = `Connections from ${address} are not allowed`;
		else if (credentials.kind !== "password" || !matches(user.password, credentials.password)) reason = "Invalid credentials";
		else return user;
		log(`from: ${address}, user: ${name}: Authentication failed: ${reason}`);
		throw new DbError("AUTHENTICATION_FAILED", `${name}: Authentication failed: password is incorrect or there is no user with such name`);
	}

	/** Puts the settings of the default profile and of the one of the user on top of others. */
	applyProfiles(user: User, settings: Settings): void {
		this.#applyProfile(this.#defaultProfile, settings, new Set());
		if (user.profile !== undefined && user.profile !== this.#defaultProfile) this.#applyProfile(user.profile, settings, new Set());
	}

	#applyProfile(name: string, settings: Settings, seen: Set<string>): void {
		const path = `profiles.${name}`;
		if (seen.has(name) || !this.#config.has(path)) return;
		seen.add(name);
		for (const key of this.#config.keys(path)) {
			const value = this.#config.string(`${path}.${key}`);
			if (/^profile(\[|$)/.test(key)) this.#applyProfile(value, settings, seen);
			else if (!/^constraints(\[|$)/.test(key)) settings.set(key, encodeUtf8(value));
		}
	}
}
