import { DbError } from "../../common/errors.ts";
import type { Engine } from "../../interpreter/context.ts";

/** Names of servers can stand for many: `host{1..3}`, `host{a,b}`, and lists with `,` for shards and `|` for copies of one shard. */

const wrong = (reason: string): DbError => new DbError("BAD_ARGUMENTS", `Function 'remote': ${reason}`);

const tooMany = (): DbError => wrong("first argument generates too many result addresses");

/** Every text of the first list with every one of the second behind it. */
function combine(heads: readonly string[], tails: readonly string[], most: number): string[] {
	if (heads.length === 0 || tails.length === 0) return [...heads, ...tails];
	if (heads.length * tails.length > most) throw tooMany();
	return heads.flatMap((head) => tails.map((tail) => head + tail));
}

/** `8..10` in braces; numbers get zeros in front if both ends are written with as many digits. */
function expandRange(inner: string, most: number): string[] {
	const reason = (text: string): DbError => wrong(`incorrect argument in braces (${text}): {${inner}}`);
	const dots = inner.lastIndexOf("..");
	const [first, last] = [inner.slice(0, dots), inner.slice(dots + 2)];
	const read = (text: string, side: string): number => {
		if (!/^\d*$/.test(text) || Number(text) > 1e15) throw reason(`Incorrect ${side} number`);
		return Number(text);
	};
	const [from, to] = [read(first, "left"), read(last, "right")];
	if (from > to) throw reason("left number is greater then right");
	if (to - from + 1 > most) throw tooMany();
	const width = first.length === last.length ? first.length : 0;
	return Array.from({ length: to - from + 1 }, (_, i) => String(from + i).padStart(width, "0"));
}

function closingBrace(text: string, start: number): number {
	let depth = 0;
	for (let i = start; i < text.length; i++) {
		if (text[i] === "{") depth++;
		else if (text[i] === "}" && --depth === 0) return i;
	}
	throw wrong("incorrect brace sequence in first argument");
}

/** The texts that a pattern stands for. Braces with the other separator in them stay as they are. */
export function expandAddresses(pattern: string, separator: "," | "|", most: number): string[] {
	if (pattern === "") return [""];
	const found: string[] = [];
	let current: string[] = [];
	for (let i = 0; i < pattern.length; i++) {
		const char = pattern[i]!;
		if (char === separator) {
			found.push(...current);
			current = [];
		} else if (char === "{") {
			const end = closingBrace(pattern, i);
			const inner = pattern.slice(i + 1, end);
			let choices = [pattern.slice(i, end + 1)];
			if (inner.includes("..")) choices = expandRange(inner, most);
			else if (inner.includes(separator)) choices = expandAddresses(inner, separator, most);
			current = combine(current, choices, most);
			i = end;
		} else current = combine(current, [char], most);
	}
	found.push(...current);
	if (found.length > most) throw tooMany();
	return found;
}

/** The port of the native protocol. */
export const nativePort = (isSecure: boolean): number => (isSecure ? 9440 : 8463);

/** `host`, `host:port` or `[::1]:port` */
export function parseAddress(text: string, defaultPort: number): { host: string; port: number } {
	if (text === "") throw new DbError("BAD_ARGUMENTS", "Empty address passed to function parseAddress");
	const closing = text.startsWith("[") ? text.indexOf("]") : -1;
	if (text.startsWith("[") && closing < 0) {
		throw new DbError(
			"BAD_ARGUMENTS",
			"Illegal address passed to function parseAddress: the address begins with opening square bracket, but no closing square bracket found",
		);
	}
	const colon = closing < 0 ? text.indexOf(":") : closing + 1;
	if (colon < 0 || colon === text.length) return { host: text, port: defaultPort };
	if (text[colon] !== ":") {
		throw new DbError("BAD_ARGUMENTS", `Illegal port prefix passed to function parseAddress: ${text.slice(colon)}`);
	}
	const port = text.slice(colon + 1);
	if (!/^\d+$/.test(port) || Number(port) > 65535) {
		throw new DbError("BAD_ARGUMENTS", `Illegal port passed to function parseAddress: ${port}`);
	}
	return { host: text.slice(0, colon), port: Number(port) };
}

const isLoopback = (host: string): boolean => host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);

/** Whether the address is that of this server. Without a server and without connections all addresses of this computer are. */
export function isOwnAddress({ host, port }: { readonly host: string; readonly port: number }, isSecure: boolean, engine: Engine): boolean {
	const own = engine.services.server?.tcpPort;
	if (isSecure && own !== undefined) return false;
	return isLoopback(host) && (port === own || (own === undefined && !engine.remotes));
}
