import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { encodeUtf8, stringToBytes } from "../../common/bstr.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import type { Configuration } from "../config/node.ts";
import type { PortMode } from "../core.ts";
import { errorText } from "../error-text.ts";
import type { HttpExchange, HttpHandler, HttpRoute } from "./exchange.ts";
import { playPage } from "./play-page.ts";
import { DynamicQuery, HttpQuery, progressText, type QuerySource, type RequestedQuery } from "./query-handler.ts";
import type { HttpRequest } from "./request.ts";
import { statusOfError } from "./status.ts";

/** Which handler answers which request, by default and with `http_handlers` in the configuration. */

const isGetOrHead = ({ method }: HttpRequest): boolean => method === "GET" || method === "HEAD";

/** Sends a text that is always the same. */
function staticHandler(content: () => Uint8Array, status = 200, contentType?: string): HttpHandler {
	return ({ response }: HttpExchange) => {
		response.useChunks();
		response.summary = () => progressText(undefined);
		try {
			const bytes = content();
			response.announceKeepAlive();
			response.status = status;
			if (contentType) response.set("Content-Type", contentType);
			response.end(bytes);
		} catch (thrown) {
			const error = toDbError(thrown);
			response.set("x-timeplus-exception-code", String(error.code));
			response.status = statusOfError(error);
			response.announceKeepAlive();
			response.end(stringToBytes(`${errorText(error)}\n`));
		}
	};
}

const queryHandler =
	(source: QuerySource, mode: PortMode): HttpHandler =>
	(exchange) =>
		new HttpQuery(exchange, source, mode).run();

/** Requests that belong to nobody else are queries. */
const asksQuery = ({ method, uri }: HttpRequest): boolean =>
	method === "POST" || method === "OPTIONS" || (/^(GET|HEAD)$/.test(method) && uri.includes("?"));

/** Browsers ask with OPTIONS whether they may send a query. */
function answerOptions({ response }: HttpExchange, config: Configuration): void {
	addConfiguredHeaders((name, value) => response.set(name, value), config);
	response.keepAlive = false;
	response.status = 204;
	response.end();
}

/** `http_options_response` in the configuration. */
export function addConfiguredHeaders(set: (name: string, value: string) => void, config: Configuration): boolean {
	const path = "http_options_response";
	if (!config.has(path)) return false;
	for (const key of config.keys(path)) {
		if (/^header(\[|$)/.test(key)) set(config.string(`${path}.${key}.name`), config.string(`${path}.${key}.value`));
	}
	return true;
}

/** Makes the handler for metrics that are chosen at a place of the configuration. */
type MetricsRoute = (path: string) => HttpHandler;

/** Where Prometheus finds the metrics. */
export function metricsRoutes(config: Configuration, metrics: MetricsRoute): HttpRoute[] {
	const handle = metrics("prometheus");
	const uris = ["/timeplusd/metrics", config.string("prometheus.endpoint", "/metrics")];
	return [{ matches: (request) => isGetOrHead(request) && uris.includes(request.uri), handle }];
}

function defaultRoutes({ config, mode, more, metrics }: RouteOptions): HttpRoute[] {
	const root = (): Uint8Array => stringToBytes(encodeUtf8(config.get("http_server_default_response") ?? "Ok.\n"));
	const query = queryHandler(new DynamicQuery(), mode);
	return [
		{ matches: (request) => isGetOrHead(request) && request.uri === "/", handle: staticHandler(root) },
		{
			matches: (request) => isGetOrHead(request) && request.uri.startsWith("/timeplusd/play"),
			handle: staticHandler(() => Buffer.from(playPage), 200, "text/html; charset=UTF-8"),
		},
		...more,
		{
			matches: asksQuery,
			handle: (exchange) => (exchange.request.method === "OPTIONS" ? answerOptions(exchange, config) : query(exchange)),
		},
		...(config.has("prometheus") && config.number("prometheus.port", 0) === 0 ? metricsRoutes(config, metrics) : []),
	];
}

type Test = (text: string) => boolean;

/** `regex:…` or a text that has to be the same. */
function testOf(expression: string): Test {
	if (!expression.startsWith("regex:")) return (text) => text === expression;
	const pattern = patternOf(expression.slice("regex:".length));
	return (text) => pattern.test(text);
}

function patternOf(expression: string): RegExp {
	try {
		return new RegExp(`^(?:${expression.replaceAll("(?P<", "(?<")})$`, "s");
	} catch (error) {
		throw new DbError(
			"CANNOT_COMPILE_REGEXP",
			`Cannot compile re2: ${expression} for http handling rule, error: ${(error as Error).message}. Look at https://github.com/google/re2/wiki/Syntax for reference.`,
		);
	}
}

/** A query from the configuration. Its parameters come from the request. */
class PredefinedQuery implements QuerySource {
	readonly readsBody = true;
	readonly #query: string;
	readonly #names: ReadonlySet<string>;
	readonly #url: RegExp | undefined;
	readonly #headers: readonly (readonly [name: string, pattern: RegExp])[];

	constructor(config: Configuration, path: string) {
		if (!config.has(`${path}.handler.query`)) {
			throw new DbError("NO_ELEMENTS_IN_CONFIG", `There is no path '${path}.handler.query' in configuration file.`);
		}
		this.#query = encodeUtf8(config.string(`${path}.handler.query`));
		this.#names = new Set(Array.from(this.#query.matchAll(/\{\s*(\w+)\s*:/g), ([, name]) => name!));
		const capture = (expression: string): RegExp | undefined => {
			const pattern = patternOf(expression.replace(/^regex:/, ""));
			return [...pattern.source.matchAll(/\(\?<(\w+)>/g)].some(([, name]) => this.#names.has(name!)) ? pattern : undefined;
		};
		const url = config.get(`${path}.url`);
		this.#url = url === undefined ? undefined : capture(url);
		this.#headers = config.keys(`${path}.headers`).flatMap((name) => {
			const expression = config.string(`${path}.headers.${name}`);
			const pattern = expression.startsWith("regex:") ? capture(expression) : undefined;
			return pattern ? [[name.toLowerCase(), pattern] as const] : [];
		});
	}

	takeParameter(name: string, value: string, { parameters }: RequestedQuery): boolean {
		if (!this.#names.has(name)) return false;
		parameters.set(name, value);
		return true;
	}

	text(): string {
		return this.#query;
	}

	addParameters({ path, headers }: HttpRequest, { parameters }: RequestedQuery): void {
		const add = (text: string, pattern: RegExp): void => {
			for (const [name, value] of Object.entries(pattern.exec(text)?.groups ?? {})) if (value !== undefined) parameters.set(name, value);
		};
		if (this.#url) add(path, this.#url);
		for (const [name, pattern] of this.#headers) add(headers.first(name), pattern);
	}
}

/** What a rule answers with if it is a text: itself, a value of the configuration or a file. */
function contentOf(expression: string, config: Configuration, userFiles: string): () => Uint8Array {
	return () => {
		if (expression.startsWith("file://")) {
			const name = expression.slice("file://".length).replace(/^\//, "");
			const path = join(realpathSync(userFiles), name);
			try {
				return readFileSync(path);
			} catch {
				throw new DbError("INCORRECT_FILE_NAME", `Invalid file name ${path} for static HTTPHandler. `);
			}
		}
		if (expression.startsWith("config://")) {
			const key = expression.slice("config://".length);
			if (key === "") {
				throw new DbError(
					"INVALID_CONFIG_PARAMETER",
					"Static handling rule handler must contain a complete configuration path, for example: config://config_key",
				);
			}
			return Buffer.from(config.get(key) ?? "Ok.\n");
		}
		return Buffer.from(expression);
	};
}

function ruleHandler(config: Configuration, path: string, mode: PortMode, userFiles: string, metrics: MetricsRoute): HttpHandler {
	const type = config.string(`${path}.handler.type`);
	switch (type) {
		case "":
			throw new DbError("INVALID_CONFIG_PARAMETER", `Handler type in config is not specified here: ${path}.handler.type`);
		case "static": {
			const content = contentOf(config.get(`${path}.handler.response_content`) ?? "Ok.\n", config, userFiles);
			const contentType = config.get(`${path}.handler.content_type`) ?? "text/plain; charset=UTF-8";
			return staticHandler(content, config.number(`${path}.handler.status`, 200), contentType);
		}
		case "dynamic_query_handler":
			return queryHandler(new DynamicQuery(config.get(`${path}.handler.query_param_name`) ?? "query"), mode);
		case "predefined_query_handler":
			return queryHandler(new PredefinedQuery(config, path), mode);
		case "prometheus":
			return metrics(`${path}.handler`);
		default:
			throw new DbError("INVALID_CONFIG_PARAMETER", `Unknown handler type '${type}' in config here: ${path}.handler.type`);
	}
}

function ruleFilter(config: Configuration, path: string): (request: HttpRequest) => boolean {
	const tests = config.keys(path).flatMap((key): ((request: HttpRequest) => boolean)[] => {
		switch (key) {
			case "handler":
				return [];
			case "url": {
				const test = testOf(config.string(`${path}.url`));
				return [(request) => test(request.path)];
			}
			case "headers":
				return config.keys(`${path}.headers`).map((name) => {
					const test = testOf(config.string(`${path}.headers.${name}`));
					return ({ headers }) => test(headers.first(name.toLowerCase()));
				});
			case "methods": {
				const methods = config
					.string(`${path}.methods`)
					.split(",")
					.map((method) => method.trim().toUpperCase());
				return [({ method }) => methods.includes(method)];
			}
			default:
				throw new DbError("UNKNOWN_ELEMENT_IN_CONFIG", `Unknown element in config: ${path}.${key}`);
		}
	});
	return (request) => tests.every((test) => test(request));
}

export interface RouteOptions {
	readonly config: Configuration;
	readonly mode: PortMode;
	/** The folder for `file://…`. */
	readonly userFiles: string;
	/** Routes in front of the one for queries, which takes everything else. */
	readonly more: readonly HttpRoute[];
	readonly metrics: MetricsRoute;
}

export function makeRoutes(options: RouteOptions): HttpRoute[] {
	const { config, mode, userFiles, metrics } = options;
	const path = "http_handlers";
	if (!config.has(path)) return defaultRoutes(options);
	return config.keys(path).flatMap((key) => {
		if (key === "defaults") return defaultRoutes(options);
		if (!key.startsWith("rule")) {
			throw new DbError("UNKNOWN_ELEMENT_IN_CONFIG", `Unknown element in config: ${path}.${key}, must be 'rule' or 'defaults'`);
		}
		const rule = `${path}.${key}`;
		return [{ matches: ruleFilter(config, rule), handle: ruleHandler(config, rule, mode, userFiles, metrics) }];
	});
}
