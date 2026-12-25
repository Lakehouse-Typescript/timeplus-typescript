/** Domains under which anybody can have a name. */
import { type ByteString, encodeUtf8 } from "../../common/bstr.ts";
import { domainSuffixes } from "./domain-suffixes.ts";

/** What a line of a list says: the domain itself, all domains right below it, or that a domain is no exception from those after all. */
export type DomainRule = "regular" | "any" | "excluded";
export type DomainList = ReadonlyMap<ByteString, DomainRule>;

/** Reads a list in the form of https://publicsuffix.org/list. The first line for a domain counts. */
export function parseDomainList(text: ByteString): DomainList {
	const list = new Map<ByteString, DomainRule>();
	for (const line of text.split("\n")) {
		const rule = line.replace(/[ \t\r\v\f]+$/, "");
		if (rule === "" || rule.startsWith("//")) continue;
		const [domain, kind] = rule.startsWith("*.")
			? ([rule.slice(2), "any"] as const)
			: rule.startsWith("!")
				? ([rule.slice(1), "excluded"] as const)
				: ([rule, "regular"] as const);
		if (!list.has(domain)) list.set(domain, kind);
	}
	return list;
}

let suffixes: Set<ByteString> | undefined;

function readSuffixes(): Set<ByteString> {
	const all = new Set<ByteString>();
	let last = "";
	for (const line of encodeUtf8(domainSuffixes).trim().split("\n")) {
		const colon = line.indexOf(":");
		if (colon >= 0) last = line.slice(0, colon);
		for (const first of line
			.slice(colon + 1)
			.trim()
			.split(" "))
			all.add(`${first}.${last}`);
	}
	return all;
}

/** Whether anybody can have a name below a domain of two parts, as for co.uk. */
export function isPublicSuffix(domain: ByteString): boolean {
	suffixes ??= readSuffixes();
	return suffixes.has(domain);
}
