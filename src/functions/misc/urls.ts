/** Functions that take links apart: host, port, path, query string and fragment. */
import { type Column, type ColumnString, ColumnVector } from "../../columns/index.ts";
import { type ByteString, bytesToString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { viewOf } from "../../common/hash/index.ts";
import { type DataType, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { TextWriter, textsOf, textToText, wrongCount } from "../text/texts.ts";
import { type DomainList, isPublicSuffix } from "./domain-lists.ts";
import { factsOf } from "./server.ts";

/** Where a part of a text is. */
interface Span {
	start: number;
	end: number;
	/** Every text that begins with the same so many bytes has its part at the same place; 0 if that is not known. */
	depends: number;
}

/** Finds a part of the text in `[start, end)`. If there is none, `part` stays empty. */
type Finder = (chars: Uint8Array, start: number, end: number, part: Span) => void;

const DOT = 46;
const SLASH = 47;
const COLON = 58;
const QUESTION_MARK = 63;
const AT = 64;
const HASH = 35;

/** What a byte means in the first part of a link. */
const ORDINARY = 0;
const FORBIDDEN = 1;
const SPECIAL = 2;
const inHost = new Uint8Array(256);
for (const char of " \t<>%{}|\\^~[];=&") inHost[char.charCodeAt(0)] = FORBIDDEN;
for (const char of ".:/?#@") inHost[char.charCodeAt(0)] = SPECIAL;
/** Bytes that a host goes on with. */
const isHostByte = Uint8Array.from(inHost, (kind, byte) => (kind === ORDINARY || byte === DOT ? 1 : 0));
const isAlphanumeric = Uint8Array.from({ length: 256 }, (_, byte) => (/[0-9A-Za-z]/.test(String.fromCharCode(byte)) ? 1 : 0));
const inScheme = isAlphanumeric.slice();
for (const char of ".-+") inScheme[char.charCodeAt(0)] = 1;

/** The place of the first `a` or `b`, or `end`. */
export function findEither(chars: Uint8Array, from: number, end: number, a: number, b: number = a): number {
	let at = from;
	while (at < end && chars[at] !== a && chars[at] !== b) at++;
	return Math.min(at, end);
}

/** The most bytes of a scheme with what follows it. */
const SCHEME = 16;

/** Where the host begins behind `scheme://` or `//`; -1 if the text cannot be a link. */
function skipScheme(chars: Uint8Array, start: number, end: number): number {
	if (start + 1 < end && chars[start] === SLASH && chars[start + 1] === SLASH) return start + 2;
	const limit = Math.min(end, start + SCHEME);
	let at = start + 1;
	while (at < limit && inScheme[chars[at]!] === 1) at++;
	if (at < limit && inHost[chars[at]!] === FORBIDDEN) return -1;
	return at + 2 < limit && chars[at] === COLON && chars[at + 1] === SLASH && chars[at + 2] === SLASH ? at + 3 : start;
}

/** A host needs a dot with something behind it. */
function setHost(chars: Uint8Array, start: number, end: number, dot: number, part: Span): void {
	if (dot < 0 || start >= end || end - dot === 1) return;
	const next = chars[dot + 1]!;
	if (next === COLON || next === SLASH || next === QUESTION_MARK || next === HASH) return;
	part.start = start;
	part.end = end;
}

const findHost: Finder = (chars, start, end, part) => {
	const first = skipScheme(chars, start, end);
	part.depends = SCHEME;
	if (first < 0) return;
	let host = first;
	let at = first;
	for (;;) {
		while (at < end && isHostByte[chars[at]!] === 1) at++;
		if (at === end || chars[at] !== AT) break;
		host = ++at;
	}
	// If this is a colon, two more bytes tell if it belongs to a scheme.
	part.depends = Math.max(at + 3 - start, SCHEME);
	if (at < end && inHost[chars[at]!] === FORBIDDEN) return;
	let dot = at - 1;
	while (dot >= first && chars[dot] !== DOT) dot--;
	setHost(chars, host, at, dot < first ? -1 : dot, part);
};

/** Follows RFC 3986 a bit closer: a name and a password may stand before the host. */
const findHostRfc: Finder = (chars, start, end, part) => {
	let at = skipScheme(chars, start, end);
	if (at < 0) return;
	let host = at;
	let dot = -1;
	let colon = -1;
	let hasUser = false;
	let hasForbidden = false;
	for (; at < end; at++) {
		const byte = chars[at]!;
		const kind = inHost[byte];
		if (kind === ORDINARY) continue;
		if (kind === FORBIDDEN) {
			if (colon < 0) return;
			hasForbidden = true;
		} else if (byte === DOT) {
			if (hasUser || colon < 0) dot = at;
		} else if (byte === COLON) {
			if (hasUser || colon >= 0) break;
			colon = at;
		} else if (byte === AT) {
			if (hasForbidden) return;
			if (hasUser) break;
			hasUser = true;
			host = at + 1;
		} else break;
	}
	setHost(chars, host, !hasUser && colon >= 0 ? colon : at, dot, part);
};

const startsWithWww = (chars: Uint8Array, at: number) =>
	chars[at] === 119 && chars[at + 1] === 119 && chars[at + 2] === 119 && chars[at + 3] === DOT;

const withoutWww =
	(find: Finder): Finder =>
	(chars, start, end, part) => {
		find(chars, start, end, part);
		if (part.end - part.start > 4 && startsWithWww(chars, part.start)) part.start += 4;
	};

const topLevelDomain =
	(find: Finder): Finder =>
	(chars, start, end, part) => {
		find(chars, start, end, part);
		const from = part.start;
		if (part.end > from && chars[part.end - 1] === DOT) part.end--;
		let dot = part.end - 1;
		while (dot >= from && chars[dot] !== DOT) dot--;
		const next = chars[dot + 1]!;
		// An address has no such domain.
		if (dot < from || (next >= 48 && next <= 57)) part.end = part.start;
		else part.start = dot + 1;
	};

/** Name, password, host and port. Without a name the path belongs to it, up to its last slash. */
const networkLocation: Finder = (chars, start, end, part) => {
	let at = end - start > 2 ? skipScheme(chars, start, end) : start;
	if (at < 0) return;
	part.start = at;
	part.end = at;
	let hasUser = false;
	let slash = end;
	let questionMark = end;
	for (; at < end; at++) {
		const byte = chars[at]!;
		const kind = inHost[byte];
		if (kind === ORDINARY) continue;
		if (kind === FORBIDDEN) {
			if (at > part.start) part.end = Math.min(at - 1, slash, questionMark);
			return;
		}
		if (byte === AT) hasUser = true;
		else if (byte === HASH || (hasUser && (byte === SLASH || byte === QUESTION_MARK))) {
			part.end = at;
			return;
		} else if (byte === SLASH) slash = at;
		else if (byte === QUESTION_MARK) questionMark = at;
	}
	part.end = hasUser ? end : Math.min(slash, questionMark);
};

/** Where the scheme ends, whatever follows. */
function schemeEnd(chars: Uint8Array, start: number, end: number): number {
	if (start === end || isAlphanumeric[chars[start]!] === 0 || chars[start]! < 65) return start;
	let at = start + 1;
	while (at < end && inScheme[chars[at]!] === 1) at++;
	return at;
}

const protocol: Finder = (chars, start, end, part) => {
	const at = schemeEnd(chars, start, end);
	if (end - at >= 4 && chars[at] === COLON) part.end = at;
};

const path =
	(withQuery: boolean): Finder =>
	(chars, start, end, part) => {
		let at = findEither(chars, start, end, SLASH);
		if (at + 1 < end && chars[at + 1] === SLASH) at = findEither(chars, at + 2, end, SLASH);
		if (at === end) return;
		part.start = at;
		part.end = withQuery ? end : findEither(chars, at, end, QUESTION_MARK, HASH);
	};

/** The part from the question mark to the fragment. */
const queryString: Finder = (chars, start, end, part) => {
	const at = findEither(chars, start, end, QUESTION_MARK);
	if (at === end) return;
	part.start = at;
	part.end = findEither(chars, at, end, HASH);
};

const fragment: Finder = (chars, start, end, part) => {
	const at = findEither(chars, start, end, HASH);
	if (at === end) return;
	part.start = at;
	part.end = end;
};

/** A question mark behind the hash sign counts too. */
const queryStringAndFragment: Finder = (chars, start, end, part) => {
	const at = findEither(chars, start, end, QUESTION_MARK);
	if (at === end) return fragment(chars, start, end, part);
	part.start = at;
	part.end = end;
};

const withoutFirst =
	(find: Finder, first: number): Finder =>
	(chars, start, end, part) => {
		find(chars, start, end, part);
		if (part.end > part.start && chars[part.start] === first) part.start++;
	};

/** The `www.` of the host. */
const www: Finder = (chars, start, end, part) => {
	let at = findEither(chars, start, end, SLASH);
	if (at === end) return;
	if (at !== start) {
		protocol(chars, start, end, part);
		const next = part.end + 1;
		part.end = start;
		if (at !== next) return;
	}
	if (chars[at + 1] !== SLASH || at + 1 >= end) return;
	at += 2;
	let host = at;
	for (; at < end; at++) {
		const byte = chars[at];
		if (byte === AT) host = at + 1;
		else if (byte === COLON || byte === SLASH || byte === QUESTION_MARK || byte === HASH) break;
	}
	if (host + 4 >= end || !startsWithWww(chars, host)) return;
	part.start = host;
	part.end = host + 4;
};

/** The name of a file without its folders. */
const baseName: Finder = (chars, start, end, part) => {
	let at = end;
	while (at > start && chars[at - 1] !== SLASH && chars[at - 1] !== 92) at--;
	part.start = at;
	part.end = end;
};

/**
 * The first part of a host that says whose it is: the one before the domain of the top level, or before that of the second level if that is
 * for everybody, as in `example.co.uk`. With `toEnd` all that follows is there too.
 */
const significantPart =
	(find: Finder, toEnd: boolean, isSuffix: (domain: ByteString) => boolean = isPublicSuffix): Finder =>
	(chars, start, end, part) => {
		find(chars, start, end, part);
		const from = part.start;
		const hostEnd = part.end;
		if (from === hostEnd) return;
		const nameEnd = chars[hostEnd - 1] === DOT ? hostEnd - 1 : hostEnd;
		const dotBefore = (place: number) => {
			let dot = place - 1;
			while (dot >= from && chars[dot] !== DOT) dot--;
			return dot;
		};
		part.end = nameEnd;
		const last = dotBefore(nameEnd);
		if (last >= from) {
			const second = dotBefore(last);
			part.end = last;
			if (second >= from) {
				if (isSuffix(bytesToString(chars, second + 1, nameEnd))) {
					part.start = dotBefore(second) + 1;
					part.end = second;
				} else part.start = second + 1;
			}
		}
		if (toEnd && part.end > part.start) part.end = hostEnd;
	};

/** The host from its significant part on, by a list of the administrator, whose domains can have any number of parts. */
const significantRest =
	(find: Finder, list: DomainList): Finder =>
	(chars, start, end, part) => {
		find(chars, start, end, part);
		const from = part.start;
		const hostEnd = part.end;
		if (from === hostEnd) return;
		const nameEnd = chars[hostEnd - 1] === DOT ? hostEnd - 1 : hostEnd;
		/** The starts of the last two parts that were passed; -1 if there are none. */
		let label = from;
		let labelBefore = -1;
		let excluded: string | undefined;
		for (let dot = findEither(chars, from, nameEnd, DOT); dot < nameEnd; dot = findEither(chars, dot + 1, nameEnd, DOT)) {
			const domain = bytesToString(chars, dot + 1, nameEnd);
			const kind = list.get(domain);
			if (kind === "regular" || kind === "any") {
				const isExcluded = excluded !== undefined && excluded === bytesToString(chars, label, nameEnd);
				part.start = kind === "any" && labelBefore >= 0 && !isExcluded ? labelBefore : label;
				part.end = hostEnd;
				return;
			}
			if (kind === "excluded") excluded = domain;
			labelBefore = label;
			label = dot + 1;
		}
		if (labelBefore >= 0) part.start = labelBefore;
		// An empty part has nothing behind it.
		part.end = part.start === label - 1 ? part.start : hostEnd;
	};

function areSame(view: DataView, a: number, b: number, size: number): boolean {
	let i = 0;
	for (; i + 4 <= size; i += 4) if (view.getInt32(a + i) !== view.getInt32(b + i)) return false;
	for (; i < size; i++) if (view.getUint8(a + i) !== view.getUint8(b + i)) return false;
	return true;
}

/** Calls `add` for the part that `find` finds in every row. Links often begin like the one before. */
function eachPart(column: Column, find: Finder, add: (out: TextWriter, chars: DataView, start: number, end: number, part: Span) => void) {
	const { chars, offsets, size } = dataOf(column) as ColumnString;
	const out = new TextWriter(size, offsets[size]! - offsets[0]!);
	const part = { start: 0, end: 0, depends: 0 };
	const view = viewOf(chars);
	/** How many bytes have to be the same as in the row before to know the part without a search, and how often they were. */
	let known = 0;
	let same = 0;
	for (let row = 0; row < size; row++) {
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		const isWorthIt = known > 0 && end - start >= known && (row < 256 || 4 * same > row);
		if (isWorthIt && areSame(view, offsets[row - 1]!, start, known)) {
			same++;
			const step = start - offsets[row - 1]!;
			part.start += step;
			part.end += step;
		} else {
			part.start = start;
			part.end = start;
			part.depends = 0;
			find(chars, start, end, part);
			known = part.depends <= end - start ? part.depends : 0;
		}
		add(out, view, start, end, part);
		out.endRow();
	}
	return out.finish();
}

const parts = (column: Column, find: Finder) =>
	eachPart(column, find, (out, chars, _start, _end, part) => out.addFrom(chars, part.start, part.end));

const withoutParts = (column: Column, find: Finder) =>
	eachPart(column, find, (out, chars, start, end, part) => {
		out.addFrom(chars, start, part.start);
		out.addFrom(chars, part.end, end);
	});

/** A function from a link to a text. */
export function linkToText(name: string, execute: (column: Column) => Column): FunctionDefinition {
	return textToText(name, execute, {
		onFixedString() {
			throw new DbError("ILLEGAL_COLUMN", "Column of type fixed_string is not supported by URL functions");
		},
	});
}

const plainHost = { "": findHost, _rfc: findHostRfc } as const;

for (const [ending, find] of Object.entries(plainHost)) {
	const bare = withoutWww(find);
	const finders: Record<string, Finder> = {
		domain: find,
		domain_without_www: bare,
		top_level_domain: topLevelDomain(find),
		first_significant_subdomain: significantPart(bare, false),
		cut_to_first_significant_subdomain: significantPart(bare, true),
		cut_to_first_significant_subdomain_with_www: significantPart(find, true),
	};
	for (const [name, finder] of Object.entries(finders)) register(linkToText(name + ending, (column) => parts(column, finder)));

	register(
		customFunction(`first_significant_subdomain_custom${ending}`, (list) => significantPart(bare, false, (domain) => list.has(domain))),
		customFunction(`cut_to_first_significant_subdomain_custom${ending}`, (list) => significantRest(bare, list)),
		customFunction(`cut_to_first_significant_subdomain_custom_with_www${ending}`, (list) => significantRest(find, list)),
		portFunction(`port${ending}`, find),
	);
}

for (const [name, find] of Object.entries<Finder>({
	netloc: networkLocation,
	protocol,
	path: path(false),
	path_full: path(true),
	query_string: withoutFirst(queryString, QUESTION_MARK),
	fragment: withoutFirst(fragment, HASH),
	query_string_and_fragment: withoutFirst(queryStringAndFragment, QUESTION_MARK),
	basename: baseName,
})) {
	register(linkToText(name, (column) => parts(column, find)));
}

for (const [name, find] of Object.entries<Finder>({
	cut_www: www,
	cut_query_string: queryString,
	cut_fragment: fragment,
	cut_query_string_and_fragment: queryStringAndFragment,
})) {
	register(linkToText(name, (column) => withoutParts(column, find)));
}

/** A function whose second argument names a list. */
function customFunction(name: string, finderFor: (list: DomainList) => Finder): FunctionDefinition {
	const check = (type: DataType, place: string, expected: string) => {
		if (type.id === "string") return;
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`Illegal type ${type.name} of ${place} argument${expected === "string" ? "" : " (TLD_list_name)"} of function ${name}. Must be ${expected}.`,
		);
	};
	return {
		name,
		arity: 2,
		constantArguments: [1],
		returnType([link, list]) {
			check(link!.type, "first", "string");
			check(list!.type, "second", "string/fixed_string");
			if (list!.constant) return link!.type;
			throw new DbError(
				"ILLEGAL_COLUMN",
				`The second argument of function ${name} should be a constant string with the name of the custom TLD`,
			);
		},
		execute([link, listName], _type, _rows, context) {
			const wanted = (dataOf(listName!.column) as ColumnString).get(0) as string;
			const list = factsOf(context).domainLists?.get(wanted);
			if (!list) throw new DbError("TLD_LIST_NOT_FOUND", `TLD list ${wanted} does not exist`);
			return parts(link!.column, finderFor(list));
		},
	};
}

/** The number behind the host. It is added to the digits of the default, as in Proton. */
function portOf(chars: Uint8Array, hostEnd: number, end: number, byDefault: number): number {
	if (chars[hostEnd] !== COLON) return byDefault;
	let port = byDefault;
	for (let at = hostEnd + 1; at < end && chars[at] !== SLASH; at++) {
		const digit = chars[at]! - 48;
		if (digit < 0 || digit > 9) return byDefault;
		port = port * 10 + digit;
		if (port > 0xffff) return byDefault;
	}
	return port;
}

function portFunction(name: string, find: Finder): FunctionDefinition {
	return {
		name,
		constantArguments: [1],
		returnType(args) {
			if (args.length !== 1 && args.length !== 2) throw wrongCount(name, args.length, "1 or 2");
			for (const [i, wanted, place] of [
				[0, "string", "first"],
				[1, "uint16", "second"],
			] as const) {
				if (!args[i] || args[i].type.id === wanted) continue;
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Illegal type ${args[i].type.name} of ${place} argument of function ${name}. Must be ${wanted}.`,
				);
			}
			return types.uint16;
		},
		execute([link, byDefault], _type, rows) {
			const usual = byDefault ? Number(dataOf(byDefault.column).get(0)) : 0;
			const { chars, offsets, step } = textsOf(link!.column);
			const ports = new Uint16Array(rows);
			const host = { start: 0, end: 0, depends: 0 };
			for (let row = 0; row < rows; row++) {
				const start = offsets[row * step]!;
				const end = offsets[row * step + 1]!;
				host.start = start;
				host.end = start;
				find(chars, start, end, host);
				ports[row] = host.end === host.start || host.end === end ? usual : portOf(chars, host.end, end, usual);
			}
			return new ColumnVector("u16", ports);
		},
	};
}
