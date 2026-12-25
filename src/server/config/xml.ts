import { DbError } from "../../common/errors.ts";
import { type ConfigNode, newNode } from "./node.ts";

const entities: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decode(text: string): string {
	return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex?: string, decimal?: string, name?: string) => {
		if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
		if (decimal) return String.fromCodePoint(Number(decimal));
		return entities[name ?? ""] ?? whole;
	});
}

const tokens =
	/<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
const attribute = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** Reads a configuration in XML. `source` names it in messages. */
export function parseXml(text: string, source = ""): ConfigNode {
	const top = newNode("");
	const open = [top];
	let end = 0;
	const fail = (message: string): never => {
		const line = text.slice(0, end).split("\n").length;
		throw new DbError("CANNOT_LOAD_CONFIG", `SAXParseException: ${message} in '${source}', line ${line}`);
	};
	for (const match of text.matchAll(tokens)) {
		if (match.index !== end) fail("not well-formed (invalid token)");
		const [whole, data, closing, name, attributes = "", isEmpty, plain] = match;
		end = match.index + whole.length;
		const current = open.at(-1)!;
		if (data !== undefined) current.text += data;
		else if (plain !== undefined) current.text += decode(plain);
		else if (closing !== undefined) {
			if (open.length === 1 || current.name !== closing) fail("mismatched tag");
			open.pop();
		} else if (name !== undefined) {
			const node = newNode(name);
			for (const [, key, double, single] of attributes.matchAll(attribute)) node.attributes.set(key!, decode(double ?? single ?? ""));
			current.children.push(node);
			if (!isEmpty) open.push(node);
		}
	}
	if (end !== text.length) fail("not well-formed (invalid token)");
	if (open.length > 1) fail("no element found");
	return top.children[0] ?? fail("no element found");
}
