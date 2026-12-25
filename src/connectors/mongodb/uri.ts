import { decodeUtf8 } from "../../common/bstr.ts";
import type { Address } from "../host.ts";
import { MongoError } from "./errors.ts";

/** Reads addresses such as `mongodb://user:password@host:port,host:port/database?option=value`. Texts are byte strings. */

const optionKinds = {
	appname: "text",
	authmechanism: "text",
	authmechanismproperties: "text",
	authsource: "text",
	compressors: "text",
	connecttimeoutms: "number",
	directconnection: "flag",
	gssapiservicename: "text",
	heartbeatfrequencyms: "number",
	journal: "flag",
	loadbalanced: "flag",
	localthresholdms: "number",
	maxpoolsize: "number",
	maxstalenessseconds: "number",
	readconcernlevel: "text",
	readpreference: "text",
	replicaset: "text",
	retryreads: "flag",
	retrywrites: "flag",
	safe: "flag",
	serverselectiontimeoutms: "number",
	serverselectiontryonce: "flag",
	socketcheckintervalms: "number",
	sockettimeoutms: "number",
	srvmaxhosts: "number",
	srvservicename: "text",
	tls: "flag",
	tlsallowinvalidcertificates: "flag",
	tlsallowinvalidhostnames: "flag",
	tlscafile: "text",
	tlscertificatekeyfile: "text",
	tlscertificatekeyfilepassword: "text",
	tlsdisablecertificaterevocationcheck: "flag",
	tlsdisableocspendpointcheck: "flag",
	tlsinsecure: "flag",
	w: "text",
	wtimeoutms: "number",
	zlibcompressionlevel: "number",
} as const;

type OptionName = keyof typeof optionKinds;
type NamesOf<Kind> = { [Name in OptionName]: (typeof optionKinds)[Name] extends Kind ? Name : never }[OptionName];

/** Names from earlier times. */
const oldNames: Readonly<Record<string, OptionName>> = {
	j: "journal",
	ssl: "tls",
	sslallowinvalidcertificates: "tlsallowinvalidcertificates",
	sslallowinvalidhostnames: "tlsallowinvalidhostnames",
	sslcertificateauthorityfile: "tlscafile",
	sslclientcertificatekeyfile: "tlscertificatekeyfile",
	sslclientcertificatekeypassword: "tlscertificatekeyfilepassword",
};

const readModes = ["primary", "primaryPreferred", "secondary", "secondaryPreferred", "nearest"] as const;

/** Which servers of a replica set may be read from. */
export interface ReadPreference {
	readonly mode: (typeof readModes)[number];
	/** The first set that some server has all tags of counts. */
	readonly tags: readonly Readonly<Record<string, string>>[];
	/** Seconds that a server may be behind the others. */
	readonly maxStaleness: number | undefined;
}

const wrong = (message: string): MongoError => new MongoError("address", message);

/** Takes escapes like `%20` out, or gives nothing if there is a wrong one. */
function unescaped(text: string): string | undefined {
	if (/%(?![0-9a-f]{2})/i.test(text)) return undefined;
	return text.replace(/%(..)/g, (_, digits: string) => String.fromCharCode(Number.parseInt(digits, 16)));
}

const howToEscape = "Percent-encode username and password according to RFC 3986";

function readHost(text: string): Address {
	const host = unescaped(text)?.toLowerCase();
	const [, inBrackets, plain, port = "27017"] = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+)[^:?]*)?$/.exec(host ?? "") ?? [];
	const name = inBrackets ?? plain;
	const isSocket = name?.endsWith(".sock");
	if (!name || Number(port) < 1 || Number(port) > 65535) throw wrong("Invalid host string in URI");
	return { host: isSocket ? unescaped(text)! : name, port: isSocket ? 0 : Number(port) };
}

const flags: Readonly<Record<string, boolean>> = {
	true: true,
	t: true,
	yes: true,
	y: true,
	1: true,
	false: false,
	f: false,
	no: false,
	n: false,
	0: false,
};

export class MongoUri {
	readonly hosts: readonly Address[];
	/** `mongodb+srv` finds the servers with a question to the name server. */
	readonly isService: boolean;
	/** Undefined without a login. */
	readonly user: string | undefined;
	readonly password: string | undefined;
	/** Empty if it is not there. */
	readonly database: string;
	readonly #options = new Map<OptionName, string | number | boolean>();
	readonly readPreference: ReadPreference;

	constructor(text: string) {
		const [, scheme, rest = ""] = /^(mongodb(?:\+srv)?):\/\/(.*)$/s.exec(text) ?? [];
		if (!scheme) throw wrong("Invalid URI Schema, expecting 'mongodb://' or 'mongodb+srv://'");
		this.isService = scheme !== "mongodb";
		const slash = rest.indexOf("/");
		const place = slash < 0 ? rest : rest.slice(0, slash);
		const [path = "", options = ""] = slash < 0 ? [] : rest.slice(slash + 1).split(/\?(.*)/s);
		const at = place.indexOf("@");
		if (at >= 0) [this.user, this.password] = this.#readLogin(place.slice(0, at));
		const hosts = place
			.slice(at + 1)
			.split(",")
			.map(readHost);
		this.hosts = hosts.filter(({ host, port }, i) => hosts.findIndex((one) => one.host === host && one.port === port) === i);
		const database = unescaped(path);
		if (database === undefined || /[/\\. "$]/.test(database)) throw wrong("Invalid database name in URI");
		this.database = database;
		const tags = this.#readOptions(options);
		this.readPreference = this.#findPreference(tags);
		this.#check(at >= 0);
	}

	#readLogin(text: string): [string, string | undefined] {
		const [name = "", password] = text.split(/:(.*)/s);
		const user = unescaped(name);
		if (user === undefined) throw wrong(`Incorrect URI escapes in username. ${howToEscape}`);
		if (password === undefined) return [user, undefined];
		if (/[:@/]/.test(password)) throw wrong(`Password "${password}" must not have unescaped chars. ${howToEscape}`);
		const plain = unescaped(password);
		if (plain === undefined) throw wrong("Incorrect URI escapes in password");
		return [user, plain];
	}

	/** Gives the sets of tags, since that option can come more than once. */
	#readOptions(text: string): Record<string, string>[] {
		const tags: Record<string, string>[] = [];
		const parts = text.split("&");
		if (parts.at(-1) === "") parts.pop();
		for (const part of parts) {
			const [name = "", escaped] = part.split(/=(.*)/s);
			if (escaped === undefined) throw wrong(`URI option "${name}" contains no "=" sign`);
			const given = (unescaped(name) ?? "").toLowerCase();
			const value = unescaped(escaped);
			const isText = value !== undefined && !decodeUtf8(value).includes("\ufffd");
			if (!isText) throw wrong(`Value for URI option "${given}" contains invalid UTF-8`);
			if (given === "readpreferencetags") {
				const pairs = value === "" ? [] : value.split(",").map((pair) => pair.split(/:(.*)/s));
				if (pairs.some(([, tag]) => tag === undefined)) throw wrong(`Unsupported value for "readPreferenceTags": "${value}"`);
				tags.push(Object.fromEntries(pairs));
			} else this.#readOption(given, value);
		}
		return tags;
	}

	/** Names that mean nothing are left out. */
	#readOption(given: string, value: string): void {
		const name = oldNames[given] ?? (given as OptionName);
		const kind = optionKinds[name];
		const refused = wrong(`Unsupported value for "${name}": "${value}"`);
		if (value === "") {
			if (name === "replicaset") throw wrong('Value for URI option "replicaset" cannot be empty string');
			if (name === "readpreference") this.#options.set(name, "");
		} else if (kind === "number") {
			const number = Number(value);
			if (!/^-?\d+$/.test(value)) throw refused;
			if (name === "heartbeatfrequencyms" && number < 500) throw wrong(`Invalid "${name}" of ${value}: must be at least 500`);
			if (name === "zlibcompressionlevel" && (number < -1 || number > 9)) {
				throw wrong(`Invalid "${name}" of ${value}: must be between -1 and 9`);
			}
			if (name === "wtimeoutms" && number < 0) throw wrong(`Unsupported wtimeoutMS value [w=${value}]`);
			this.#options.set(name, number);
		} else if (kind === "flag") {
			const flag = flags[value.toLowerCase()];
			if (flag === undefined) throw refused;
			if (name === "tls" && (this.flag("tls") ?? flag) !== flag) {
				const [old, now] = given === "ssl" ? [flag, !flag] : [!flag, flag];
				throw wrong(`Deprecated option 'ssl=${old}' conflicts with canonical name 'tls=${now}'`);
			}
			this.#options.set(name, flag);
		} else if (kind === "text") {
			if (name === "appname" && value.length > 128) throw refused;
			this.#options.set(name, value);
		}
	}

	#findPreference(tags: Record<string, string>[]): ReadPreference {
		const given = this.text("readpreference") ?? "primary";
		const mode = readModes.find((one) => one.toLowerCase() === given.toLowerCase());
		if (!mode) throw wrong(`Error while assigning URI read preference: Unsupported readPreference value [readPreference=${given}]`);
		const seconds = this.number("maxstalenessseconds");
		const maxStaleness = seconds === -1 ? undefined : seconds;
		if (mode === "primary" && (tags.length > 0 || maxStaleness !== undefined)) throw wrong("Invalid readPreferences");
		return { mode, tags, maxStaleness };
	}

	#check(hasLogin: boolean): void {
		const { hosts, user } = this;
		const w = this.text("w");
		if (w !== undefined && Number(w) < -3) throw wrong(`Error while parsing the 'w' URI option: Unsupported w value [w=${w}]`);
		if (this.flag("journal") && (w === "0" || w === "-1")) {
			throw wrong(`Error while parsing the 'w' URI option: Journal conflicts with w value [w=${w}]`);
		}
		const apart = [
			"tlsallowinvalidcertificates",
			"tlsallowinvalidhostnames",
			"tlsdisableocspendpointcheck",
			"tlsdisablecertificaterevocationcheck",
		];
		if (this.flag("tlsinsecure") !== undefined && apart.some((name) => this.#options.has(name as OptionName))) {
			throw wrong(`tlsinsecure may not be specified with ${apart.slice(0, 3).join(", ")}, or ${apart[3]}`);
		}
		const mechanism = this.text("authmechanism");
		const source = this.text("authsource");
		if (mechanism === undefined) {
			if (hasLogin && !user) throw wrong("Default authentication mechanism requires username");
		} else {
			const kind = mechanism.toUpperCase();
			const isOutside = kind === "GSSAPI" || kind === "MONGODB-X509";
			if (kind !== "MONGODB-X509" && !user) throw wrong(`'${mechanism}' authentication mechanism requires username`);
			if (isOutside && source !== undefined && source !== "$external") throw wrong('GSSAPI and X509 require "$external" authSource');
			if (kind === "MONGODB-X509" && this.password !== undefined) {
				throw wrong(`'${mechanism}' authentication mechanism does not accept a password`);
			}
		}
		if (this.flag("directconnection") && hosts.length > 1) throw wrong("Multiple seeds not allowed with directConnection option");
		if (this.flag("loadbalanced")) {
			const conflict = (what: string): MongoError => wrong(`URI with "loadbalanced" enabled must not contain ${what}`);
			if (hosts.length > 1) throw conflict("more than one host");
			if (this.text("replicaset") !== undefined) throw conflict('option "replicaset"');
			if (this.flag("directconnection")) throw conflict('option "directconnection" enabled');
		}
		if (this.isService) {
			if (hosts.length > 1) throw wrong("Multiple service names are prohibited in an SRV URI");
			if (hosts[0]!.host.split(".").length < 3) throw wrong("Invalid service name in URI");
			if (hosts[0]!.port !== 27017) throw wrong("Port numbers are prohibited in an SRV URI");
		} else {
			for (const name of ["srvservicename", "srvmaxhosts"] as const) {
				if (this.#options.has(name)) throw wrong(`${name} must not be specified with a non-SRV URI`);
			}
		}
	}

	text(name: NamesOf<"text">): string | undefined {
		return this.#options.get(name) as string | undefined;
	}

	number(name: NamesOf<"number">): number | undefined {
		return this.#options.get(name) as number | undefined;
	}

	flag(name: NamesOf<"flag">): boolean | undefined {
		return this.#options.get(name) as boolean | undefined;
	}

	/** Whether connections are encrypted: said so, or there are options for that. */
	get isSecure(): boolean {
		return this.flag("tls") ?? [...this.#options.keys()].some((name) => name.startsWith("tls"));
	}
}
