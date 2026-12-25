import { stringToBytes } from "../common/bstr.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { readIpv4, readIpv6, writeIpv4Text, writeIpv6Text } from "../serialization/quoted.ts";
import type { AllowedHosts } from "./ast.ts";

/** Hosts from which a user can connect. Hosts that mean the same are written in one way. */

/** 4 or 16 bytes. */
export type Address = Uint8Array;

export function parseAddress(text: string): Address {
	const input = new ByteReader(stringToBytes(text));
	const isShort = !text.includes(":");
	const address = new Uint8Array(isShort ? 4 : 16);
	if (isShort) {
		const value = readIpv4(input);
		if (value !== undefined && input.remaining === 0) {
			new DataView(address.buffer).setUint32(0, value);
			return address;
		}
	} else if (readIpv6(input, address) && input.remaining === 0) return address;
	throw new DbError("POCO_EXCEPTION", `Invalid address: ${text}`);
}

export function addressText(address: Address): string {
	const output = new ByteWriter(48);
	if (address.length === 4) writeIpv4Text(output, new DataView(address.buffer).getUint32(0));
	else writeIpv6Text(output, address, 0);
	return output.toString();
}

/** A mask of `bits` ones. */
export function maskOf(bits: number, length: number): Address {
	const mask = new Uint8Array(length);
	for (let i = 0; i < length; i++) mask[i] = 0xff00 >> Math.min(Math.max(bits - 8 * i, 0), 8);
	return mask;
}

function prefixLength(mask: Address): number {
	let bits = 0;
	while (bits < mask.length * 8 && mask[bits >> 3]! & (128 >> (bits & 7))) bits++;
	return bits;
}

/** An address as `::ffff:a.b.c.d`; masks have ones in front. */
export function widen(address: Address, isMask: boolean): Address {
	if (address.length === 16) return address;
	const wide = new Uint8Array(16);
	wide.fill(255, isMask ? 0 : 10, 12);
	wide.set(address, 12);
	return wide;
}

export const isSameAddress = (a: Address, b: Address) => a.length === b.length && a.every((byte, i) => byte === b[i]);

function isLoopback(address: Address): boolean {
	if (address.length === 4) return address[0] === 127;
	const short = widen(address.subarray(12), false);
	return (
		(isSameAddress(short, address) && address[12] === 127) || (address[15] === 1 && address.subarray(0, 15).every((byte) => byte === 0))
	);
}

function addUnique(list: string[], value: string): void {
	if (!list.includes(value)) list.push(value);
}

/** Adds an address or a net such as `10.0.0.0/8` or `10.0.0.0/255.0.0.0`. */
export function addSubnet(hosts: AllowedHosts, text: string): void {
	const slash = text.indexOf("/");
	let prefix = parseAddress(slash < 0 ? text : text.slice(0, slash));
	const maskText = slash < 0 ? String(prefix.length * 8) : text.slice(slash + 1);
	let mask = /^\d*$/.test(maskText) ? maskOf(Number(maskText), prefix.length) : parseAddress(maskText);
	if (mask.length !== prefix.length) {
		mask = widen(mask, true);
		prefix = widen(prefix, false);
	}
	prefix = prefix.map((byte, i) => byte & mask[i]!);
	const length = prefixLength(mask);
	if (mask.every((byte) => byte === 0)) hosts.any = true;
	else if (isLoopback(prefix)) hosts.local = true;
	else if (length === mask.length * 8) addUnique(hosts.addresses, addressText(prefix));
	else {
		const isPrefix = isSameAddress(maskOf(length, mask.length), mask);
		addUnique(hosts.subnets, `${addressText(prefix)}/${isPrefix ? length : addressText(mask)}`);
	}
}

const isLocalName = (name: string) => name.toLowerCase() === "localhost";

export function addHostName(hosts: AllowedHosts, name: string): void {
	if (isLocalName(name)) hosts.local = true;
	else addUnique(hosts.names, name);
}

export function addHostRegexp(hosts: AllowedHosts, regexp: string): void {
	if (isLocalName(regexp)) hosts.local = true;
	else if (regexp === ".*") hosts.any = true;
	else addUnique(hosts.regexps, regexp);
}

/** Proton takes only one pattern, and none next to a regular expression. */
export function addHostPattern(hosts: AllowedHosts, pattern: string): void {
	if (isLocalName(pattern) || pattern === "127.0.0.1" || pattern === "::1") hosts.local = true;
	else if (pattern === "%" || pattern === "0.0.0.0/0" || pattern === "::/0") hosts.any = true;
	else if (hosts.likePatterns.length === 0 && hosts.regexps.length === 0) hosts.likePatterns.push(pattern);
}

export function noHosts(): AllowedHosts {
	return { addresses: [], subnets: [], names: [], regexps: [], likePatterns: [] };
}

/** Adds all hosts of `more` to `hosts`. */
export function addHosts(hosts: AllowedHosts, more: AllowedHosts): void {
	if (more.any) hosts.any = true;
	if (more.local) hosts.local = true;
	for (const list of ["addresses", "subnets", "names", "regexps"] as const) {
		for (const host of more[list]) addUnique(hosts[list], host);
	}
	for (const pattern of more.likePatterns) addHostPattern(hosts, pattern);
}
