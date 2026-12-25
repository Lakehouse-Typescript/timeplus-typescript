import { likeToRegex } from "../common/regex/like.ts";
import {
	type Address,
	addHostName,
	addHostRegexp,
	addressText,
	addSubnet,
	isSameAddress,
	maskOf,
	noHosts,
	parseAddress,
	widen,
} from "../parser/access-hosts.ts";
import type { AllowedHosts } from "../parser/ast.ts";

/** Tells whether somebody may log in from an address. */

/** What the machine knows about names and addresses. */
export interface Network {
	/** The addresses of a host; throws or gives none if it is not known. */
	resolve(name: string): Promise<readonly string[]>;
	/** The names of an address. */
	reverse(address: string): Promise<readonly string[]>;
	/** The addresses of this machine. */
	ownAddresses(): readonly string[];
}

/** For programs that cannot ask anybody. */
export const noNetwork: Network = {
	resolve: async () => [],
	reverse: async () => [],
	ownAddresses: () => ["::1"],
};

const loopback = parseAddress("::1");
const shortLoopback = parseAddress("::ffff:127.0.0.0");

/** The address with 16 bytes. All that begin with 127 are `::1`. */
function wide(text: string): Address {
	const address = widen(parseAddress(text), false);
	return isSameAddress(address.subarray(0, 13), shortLoopback.subarray(0, 13)) ? loopback : address;
}

const isLoopback = (address: Address) => isSameAddress(address, loopback);

/** Whether an address is one that only programs of the same machine can have. */
export const isFromHere = (address: string): boolean => address !== "" && isLoopback(wide(address));

function isInSubnet(address: Address, subnet: string): boolean {
	const [prefixText = "", maskText = ""] = subnet.split("/");
	const prefix = parseAddress(prefixText);
	const mask = widen(/^\d+$/.test(maskText) ? maskOf(Number(maskText), prefix.length) : parseAddress(maskText), true);
	return widen(prefix, false).every((byte, i) => byte === (address[i]! & mask[i]!));
}

/** `%` and `_` in the place of numbers or digits: all addresses that such a pattern can mean. */
function subnetOfPattern(pattern: string): string {
	if (pattern.includes("/") || !/[%_]/.test(pattern)) return pattern;
	const fill = (digit: string, number: string) => parseAddress(pattern.replaceAll("_", digit).replaceAll("%", number));
	const [least, most] = pattern.includes(":") ? [fill("0", "0000"), fill("f", "ffff")] : [fill("_", "0"), fill("_", "255")];
	return `${addressText(least)}/${addressText(least.map((byte, i) => ~(byte ^ most[i]!)))}`;
}

/** What the pattern of `HOST LIKE` stands for. */
function hostsOfPattern(pattern: string): AllowedHosts {
	const hosts = noHosts();
	if (/^\d+\./.test(pattern) || /^([\dA-F]{4}:|::)/i.test(pattern)) addSubnet(hosts, subnetOfPattern(pattern));
	else if (/[%_]/.test(pattern)) addHostRegexp(hosts, likeToRegex(pattern));
	else addHostName(hosts, pattern);
	return hosts;
}

/** Whether a client with this address is one of the hosts. Without an address it is this machine. */
export async function isAllowed(hosts: AllowedHosts, from: string, network: Network): Promise<boolean> {
	const client = from === "" ? loopback : wide(from);
	const isLocal = () => isLoopback(client) || network.ownAddresses().some((address) => isSameAddress(wide(address), client));
	const isAddressOf = async (name: string) => {
		const addresses = await network.resolve(name).catch(() => []);
		return addresses.some((address) => isSameAddress(wide(address), client));
	};
	let names: Promise<readonly string[]> | undefined;
	const clientNames = async () => {
		const found = await network.reverse(from).catch(() => []);
		// Names that lead to other addresses could be made up by anybody.
		for (const name of found) if (!(await isAddressOf(name))) return [];
		return found;
	};
	const isOneOf = async (hosts: AllowedHosts): Promise<boolean> => {
		if (hosts.any || (hosts.local && isLocal())) return true;
		const { addresses, subnets, regexps, likePatterns } = hosts;
		if (addresses.map(wide).some((address) => (isLoopback(address) ? isLocal() : isSameAddress(address, client)))) return true;
		if (subnets.some((subnet) => isInSubnet(client, subnet))) return true;
		for (const name of hosts.names) if (await isAddressOf(name)) return true;
		for (const regexp of regexps) {
			names ??= clientNames();
			if ((await names).some((name) => new RegExp(regexp, "s").test(name))) return true;
		}
		for (const pattern of likePatterns) if (await isOneOf(hostsOfPattern(pattern))) return true;
		return false;
	};
	return isOneOf(hosts);
}
