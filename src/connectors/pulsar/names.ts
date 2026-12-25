import type { Address } from "../host.ts";
import { PulsarError } from "./errors.ts";

/** Addresses of services and names of topics. */

const defaultPorts: Readonly<Record<string, number>> = { pulsar: 6650, "pulsar+ssl": 6651, http: 8080, https: 8443 };

export interface ServiceUrl {
	readonly usesTls: boolean;
	/** Topics are looked up with requests of HTTP. */
	readonly usesHttp: boolean;
	readonly addresses: readonly Address[];
}

function parseAddress(text: string, port: number): Address {
	const address = text.replace(/\/.*$/s, "");
	const [host = "", own, ...more] = address.split(":");
	if (own === undefined) return { host, port };
	const number = /^\s*[+-]?\d+/.exec(own);
	if (more.length > 0 || !number || Number(number[0]) < 0 || Number(number[0]) > 65535) throw new Error(`invalid hostname: ${address}`);
	return { host, port: Number(number[0]) };
}

/** Reads an address such as `pulsar://one:6650,two:6650`. */
export function parseServiceUrl(url: string): ServiceUrl {
	const end = url.indexOf("://");
	if (end < 0) throw new Error(`The scheme part is missing: ${url}`);
	if (end === 0) throw new Error(`Expected scheme name at index 0: ${url}`);
	const scheme = url.slice(0, end);
	const port = Object.hasOwn(defaultPorts, scheme) ? defaultPorts[scheme] : undefined;
	if (port === undefined) throw new Error(`Invalid scheme: ${scheme}`);
	const rest = url.slice(end + 3);
	if (rest.startsWith("/")) throw new Error(`authority component is missing in service uri: ${url}`);
	const parts = rest.split(",");
	if (parts.at(-1) === "") parts.pop();
	if (parts.length === 0) throw new Error("No service url is provided yet");
	return {
		usesTls: /(ssl|https)$/.test(scheme),
		usesHttp: scheme.startsWith("http"),
		addresses: parts.map((part) => parseAddress(part, port)),
	};
}

export const partitionSuffix = "-partition-";

/** The whole name of a topic, such as `persistent://tenant/namespace/topic`. */
export function topicName(name: string): string {
	const invalid = (): never => {
		throw new PulsarError("InvalidTopicName");
	};
	let whole = name;
	if (!name.includes("://")) {
		const parts = name.split("/");
		if (parts.length !== 1 && parts.length !== 3) invalid();
		whole = parts.length === 3 ? `persistent://${name}` : `persistent://public/default/${name}`;
	}
	const [domain, ...rest] = whole.replace("://", "/").split("/");
	if (domain !== "persistent" && domain !== "non-persistent") invalid();
	// Old names have a cluster after the tenant.
	const spaces = rest.splice(0, rest.length === 3 ? 2 : 3);
	if (rest.length === 0 || rest.join("/") === "" || !spaces.every((space) => /^[-=:.\w]+$/.test(space))) invalid();
	return `${domain}://${[...spaces, ...rest].join("/")}`;
}

export const partitionName = (topic: string, partition: number): string => `${topic}${partitionSuffix}${partition}`;

/** The path of a topic in requests of HTTP. */
export function topicPath(topic: string): { readonly path: string; readonly isOld: boolean } {
	const [domain, ...rest] = topic.replace("://", "/").split("/");
	const spaces = rest.splice(0, rest.length === 3 ? 2 : 3);
	return { path: [domain, ...spaces, encodeURIComponent(rest.join("/"))].join("/"), isOld: spaces.length === 3 };
}
