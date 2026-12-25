import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { bytesToString } from "../src/common/bstr.ts";
import { ByteReader } from "../src/common/bytes.ts";
import type { Settings } from "../src/common/settings.ts";
import type { FunctionDefinition } from "../src/functions/function.ts";
import { type AggregateTraits, type Counters, newCounters, type RewriteContext } from "../src/interpreter/rewrite/index.ts";
import { backQuoteIfNeeded, cloneNode, type Expression, formatNode } from "../src/parser/index.ts";
import { formatSettingsFrom, getSerialization } from "../src/serialization/index.ts";
import { type DataType, parseType } from "../src/types/index.ts";

/** Asks a real Proton for all that the rewriting of queries wants to know, one question at a time and waiting for the answer. */

const worker = `
const { workerData } = require("node:worker_threads");
const { port, flag } = workerData;
port.on("message", async ({ url, sql, auth }) => {
	let answer;
	try {
		const response = await fetch(url, { method: "POST", body: sql, headers: { authorization: auth } });
		const code = Number(response.headers.get("x-timeplus-exception-code") ?? 0);
		answer = { code, bytes: new Uint8Array(await response.arrayBuffer()) };
	} catch (error) {
		answer = { code: -1, bytes: new TextEncoder().encode(String(error)) };
	}
	port.postMessage(answer);
	Atomics.store(flag, 0, 1);
	Atomics.notify(flag, 0);
});
`;

export interface Answer {
	/** Number of the error, 0 if there is none. */
	readonly code: number;
	readonly text: string;
}

export class SyncServer {
	readonly #flag = new Int32Array(new SharedArrayBuffer(4));
	readonly #port;
	readonly #worker;
	readonly #url: string;
	readonly #auth: string;

	constructor(port = 8123) {
		const channel = new MessageChannel();
		this.#port = channel.port1;
		this.#worker = new Worker(worker, {
			eval: true,
			workerData: { port: channel.port2, flag: this.#flag },
			transferList: [channel.port2],
		});
		this.#worker.unref();
		this.#port.unref();
		this.#url = process.env.PROTON_URL ?? `http://localhost:${port}`;
		this.#auth = `Basic ${btoa(`${process.env.PROTON_USER ?? "proton"}:${process.env.PROTON_PASSWORD ?? "proton@t+"}`)}`;
	}

	/** Runs a query. The text of the answer is a byte string. */
	run(sql: string, options: Record<string, string> = {}): Answer {
		Atomics.store(this.#flag, 0, 0);
		this.#port.postMessage({ url: `${this.#url}/?${new URLSearchParams(options)}`, sql: Buffer.from(sql, "latin1"), auth: this.#auth });
		Atomics.wait(this.#flag, 0, 0);
		const { code, bytes } = receiveMessageOnPort(this.#port)!.message;
		return { code, text: bytesToString(bytes) };
	}

	close(): Promise<number> {
		return this.#worker.terminate();
	}
}

/** Turns the text of a TSV cell back into the string. */
export function unescape(text: string): string {
	const codes: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", 0: "\0" };
	return text.replace(/\\(.)/gs, (_, code: string) => codes[code] ?? code);
}

/** The part of the options that gives rows of TSV cells. Throws if there is an error. */
export function rows(answer: Answer): string[][] {
	if (answer.code) throw new ServerError(answer);
	const lines = answer.text.split("\n");
	lines.pop();
	return lines.map((line) => line.split("\t").map(unescape));
}

export class ServerError extends Error {
	readonly answer: Answer;
	constructor(answer: Answer) {
		super(answer.text);
		this.answer = answer;
	}
}

interface KnownFunction {
	readonly name: string;
	readonly anyCase: boolean;
	readonly isAggregate: boolean;
}

const combinators = [
	...["_distinct_streaming", "_distinct_retract", "_time_weighted", "_simple_state", "_or_default", "_for_each", "_resample"],
	...["_distinct", "_or_null", "_array", "_state", "_merge", "_map", "_if"],
];

const defaultWhenEmpty = /^(count|unique.*|uniq.*|group_.*array.*|sum_map.*|__count_retract|count_distinct)$/i;
const dependsOnOrder =
	/^(any|any_last|any_heavy|first_value|last_value|earliest|latest|group_array(_.*)?|arg_min|arg_max|top_k.*|quantile.*|median.*|lag|lead)$/i;

const stateful = new Set([
	"neighbor",
	"running_difference",
	"running_accumulate",
	"lag",
	"lags",
	"row_number_in_block",
	"row_number_in_all_blocks",
]);
const injective = new Set([
	...[
		"negate",
		"bit_not",
		"reverse",
		"hex",
		"unhex",
		"to_string",
		"tuple_cast",
		"tuple",
		"base64_encode",
		"plus",
		"minus",
		"bitmap_to_array",
	],
	...["to_fixed_string", "xx_hash64", "ip_v4_num_to_string", "uuid_string_to_num", "uuid_num_to_string", "array_cast"],
]);

/** The functions of the server. What the server does not tell is written down here for the more common ones. */
export class ServerFunctions {
	readonly #byName = new Map<string, KnownFunction>();
	readonly #anyCase = new Map<string, KnownFunction>();
	readonly #server: SyncServer;

	constructor(server: SyncServer) {
		this.#server = server;
		this.reload();
	}

	reload(): void {
		this.#byName.clear();
		this.#anyCase.clear();
		const found = rows(this.#server.run("SELECT name, is_aggregate, case_insensitive, alias_to FROM system.functions FORMAT TSV"));
		for (const [name, isAggregate, anyCase, aliasTo] of found as [string, string, string, string][]) {
			const known = { name: aliasTo || name, isAggregate: isAggregate === "1", anyCase: anyCase === "1" };
			this.#byName.set(name, known);
			if (known.anyCase) this.#anyCase.set(name.toLowerCase(), known);
		}
	}

	#find(name: string, isAggregate: boolean): KnownFunction | undefined {
		const found = this.#byName.get(name) ?? this.#anyCase.get(name.toLowerCase());
		return found?.isAggregate === isAggregate ? found : undefined;
	}

	findFunction(name: string): FunctionDefinition | undefined {
		const found = this.#find(name, false);
		if (!found) return undefined;
		return { ...found, stateful: stateful.has(found.name), injective: injective.has(found.name) } as unknown as FunctionDefinition;
	}

	findAggregateFunction(name: string): AggregateTraits | undefined {
		const found = this.#find(name, true);
		if (found) {
			return { defaultWhenEmpty: defaultWhenEmpty.test(found.name), dependsOnOrder: dependsOnOrder.test(found.name) };
		}
		const lower = name.toLowerCase();
		const suffix = combinators.find((combinator) => lower.endsWith(combinator));
		return suffix ? this.findAggregateFunction(name.slice(0, -suffix.length)) : undefined;
	}
}

/** The text of an expression without the parts that only have a meaning inside of its query. */
export function plainText(node: Expression): string {
	const strip = (value: unknown): unknown => {
		if (value === null || typeof value !== "object") return value;
		if (Array.isArray(value)) return value.map(strip);
		const { table, cteName, ...rest } = value as Record<string, unknown>;
		const keepsTable = rest.kind !== "identifier" && table !== undefined;
		return Object.fromEntries(Object.entries(keepsTable ? { ...rest, table } : rest).map(([key, child]) => [key, strip(child)]));
	};
	return formatNode(strip(cloneNode(node)) as Expression);
}

/** What the rewriting of one query asks, answered by the server. */
export class ServerContext implements RewriteContext {
	readonly settings: Settings;
	readonly counters: Counters = newCounters();
	readonly #server: SyncServer;
	readonly #functions: ServerFunctions;
	readonly #options: Record<string, string>;

	constructor(server: SyncServer, functions: ServerFunctions, settings: Settings, options: Record<string, string>) {
		this.#server = server;
		this.#functions = functions;
		this.settings = settings;
		this.#options = options;
	}

	withSettings(settings: Settings): ServerContext {
		const context = new ServerContext(this.#server, this.#functions, settings, this.#options);
		return Object.assign(context, { counters: this.counters });
	}

	/** Rows of a query with the settings of the session. */
	ask(sql: string): string[][] {
		return rows(this.#server.run(sql, { default_format: "TSV", ...this.#options }));
	}

	findFunction(name: string): FunctionDefinition | undefined {
		return this.#functions.findFunction(name);
	}

	findAggregateFunction(name: string): AggregateTraits | undefined {
		return this.#functions.findAggregateFunction(name);
	}

	evaluate(expression: Expression) {
		const text = plainText(expression);
		const [[isConstant, typeName] = [], [value] = []] = [
			...this.ask(`SELECT is_constant(${text}), to_type_name(${text})`),
			...this.ask(`SELECT ${text}`),
		];
		if (isConstant !== "true") throw new Error("not constant");
		const type = parseType(typeName!);
		const builder = type.builder();
		const escaped = value!.replace(/[\\\t\n]/g, (char) => `\\${char === "\t" ? "t" : char === "\n" ? "n" : char}`);
		const input = new ByteReader(Buffer.from(value === "\\N" ? value : escaped, "latin1"));
		getSerialization(type).readText("escaped", input, builder, formatSettingsFrom(this.settings));
		return { value: builder.finish().get(0), type };
	}

	typeOf(expression: Expression, columns: Iterable<{ name: string; type: DataType }>): DataType {
		const list = Array.from(columns, ({ name, type }) => `${backQuoteIfNeeded(name)} ${type.name}`).join(", ");
		const source = list ? ` FROM null('${list.replace(/[\\']/g, "\\$&")}')` : "";
		return parseType(this.ask(`DESCRIBE TABLE (SELECT ${plainText(expression)} AS result${source})`)[0]![1]!);
	}
}
