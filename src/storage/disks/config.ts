import { stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { sipHash128 } from "../../common/hash/sip.ts";
import type { FunctionCall } from "../../parser/ast.ts";
import { formatLiteral, formatNode } from "../../parser/index.ts";
import { type ConfigNode, newNode } from "../../server/config/node.ts";
import type { NamedCollections } from "../named-collections.ts";

const syntaxError = (message: string): DbError => new DbError("POCO_EXCEPTION", `Syntax error: ${message}`);

/** What is written about a disk, a volume or a policy: values with names. */
export class PlaceConfig {
	readonly node: ConfigNode;

	constructor(node: ConfigNode) {
		this.node = node;
	}

	/** All values with a name. */
	all(name: string): readonly ConfigNode[] {
		return this.node.children.filter((child) => child.name === name);
	}

	has(name: string): boolean {
		return this.all(name).length > 0;
	}

	/** The first value with a name. */
	string(name: string, otherwise = ""): string {
		return this.all(name)[0]?.text.trim() ?? otherwise;
	}

	/** A whole number that is not negative. */
	size(name: string, otherwise = 0): number {
		if (!this.has(name)) return otherwise;
		const text = this.string(name);
		if (!/^\d+$/.test(text)) throw syntaxError(`Not a valid unsigned integer: ${text}`);
		return Number(text);
	}

	number(name: string, otherwise = 0): number {
		if (!this.has(name)) return otherwise;
		const text = this.string(name);
		const value = text === "" ? Number.NaN : Number(text);
		if (Number.isNaN(value)) throw syntaxError(`Not a valid floating-point number: ${text}`);
		return value;
	}

	bool(name: string, otherwise = false): boolean {
		if (!this.has(name)) return otherwise;
		const text = this.string(name);
		if (/^[+-]?\d+$/.test(text)) return Number(text) !== 0;
		if (/^(true|yes|on)$/i.test(text)) return true;
		if (/^(false|no|off)$/i.test(text)) return false;
		throw syntaxError(`Cannot convert to boolean: ${text}`);
	}

	section(name: string): PlaceConfig | undefined {
		const [node] = this.all(name);
		return node && new PlaceConfig(node);
	}

	/** Everything that is in it, by name. */
	get sections(): readonly (readonly [name: string, config: PlaceConfig])[] {
		return this.node.children.map((child) => [child.name, new PlaceConfig(child)] as const);
	}
}

function wrong(message: string): DbError {
	return new DbError("BAD_ARGUMENTS", `Incorrect configuration: ${message}. Example of expected configuration: \`(type=s3 ...\`)\``);
}

/** The name of a disk that belongs to a table comes from its definition, so that it stays the same. */
export const ownDiskName = (definition: FunctionCall): string =>
	`__tmp_internal_${BigInt.asUintN(128, sipHash128(stringToBytes(formatNode(definition))))}`;

/** Reads `disk(type = local, path = '…')`. Values that are not there may come from a named collection. */
export function readDiskCall({ args }: FunctionCall, collections: NamedCollections): PlaceConfig {
	if (args.length === 0) throw wrong("expected non-empty list of arguments");
	const values = args.map((argument): ConfigNode => {
		const pair = argument.kind === "function" && argument.name === "equals" ? argument.args : undefined;
		if (!pair) throw wrong("expected configuration arguments as key=value pairs");
		const [key, value] = pair;
		if (key?.kind !== "identifier") throw wrong("expected the key (key=value) to be identifier");
		if (value?.kind === "identifier") return newNode(key.parts.join("."), [], value.parts.join("."));
		if (value?.kind !== "literal") throw wrong("expected values to be literals or identifiers");
		return newNode(key.parts.join("."), [], value.value.type === "string" ? value.value.value : formatLiteral(value.value));
	});
	const config = new PlaceConfig(newNode("disk", values));
	const from = config.string("named_collection");
	if (from === "") return config;
	for (const [name, { value, overridable }] of collections.get(from).entries) {
		if (!config.has(name)) values.push(newNode(name, [], value));
		else if (overridable === false) {
			throw new DbError("BAD_ARGUMENTS", `Override not allowed for key '${name}' from named collection '${from}'`);
		}
	}
	return config;
}
