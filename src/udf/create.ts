import { aggregateCombinators, findAggregateFamily } from "../aggregates/index.ts";
import { decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { findFunction } from "../functions/function.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { normalizeFunctionNames } from "../interpreter/rewrite/normalize.ts";
import { QueryRewriteContext } from "../interpreter/rewrite-context.ts";
import { walk } from "../parser/children.ts";
import { formatNode, parseStatement } from "../parser/index.ts";
import { urlParts } from "../storage/http.ts";
import { normalPath } from "../storage/user-files.ts";
import { parseType } from "../types/index.ts";
import type { FunctionConfig } from "./config.ts";
import type { CodeFunction, ExecutableFunction, RemoteFunction, SqlFunction, UserFunction, UserFunctionArgument } from "./definition.ts";

/** Checks of what is given for a new function, in the order of Proton. */

const languages = ["executable", "remote", "javascript", "python", "sql"] as const;

const DELTA = "_tp_delta";

export function checkName(name: string): void {
	const invalid = (problem: string): DbError => new DbError("UDF_INVALID_NAME", `UDF name ${problem}`);
	if (name === "") throw invalid("must not be empy");
	if (/[^0-9A-Za-z_]/.test(name)) throw invalid("can contain only alphabetic, numbers and underscores");
	if (!/[A-Za-z]/.test(name)) throw invalid("shall contain at lest one alphabetic");
	if (/^\d/.test(name)) throw new DbError("UDF_INVALID_NAME", "UDF name's first char shall be an alphabetic or underscore");
	const lower = name.toLowerCase();
	const suffix = aggregateCombinators().find((combinator) => lower.endsWith(combinator.name));
	if (suffix) throw invalid(`can not end up with ${suffix.name}, because it is key word suffix`);
}

/** Whether a function with this name belongs to the engine. */
export function builtInKind(name: string): "function" | "aggregate function" | undefined {
	if (findFunction(name)) return "function";
	return findAggregateFamily(name) ? "aggregate function" : undefined;
}

const languageNames = { javascript: "JavaScript", python: "Python" } as const;

/** Looks at the code of a function before anything else, and gives aggregate functions the argument for changes. */
export async function checkCode(config: FunctionConfig, context: QueryContext): Promise<FunctionConfig> {
	const language = config.text("type");
	if (language !== "javascript" && language !== "python") return config;
	const { code } = context.engine.userFunctions;
	const name = config.text("name");
	code.checkEnabled(language);
	if (language === "python") {
		if (/^table/i.test(config.text("return_type"))) {
			throw new DbError("UNSUPPORTED", "Python UDF does not support TABLE return type. Use a Python external stream instead.");
		}
	}
	if (!config.has("source")) {
		const end = language === "python" ? "" : " already exists";
		throw new DbError("FUNCTION_ALREADY_EXISTS", `Missing 'source' property of ${languageNames[language]} function '${name}'${end}`);
	}
	const isAggregate = config.flag("is_aggregation");
	const init = config.text("init_function_name");
	const ownEmit = await code.check({ name, language, source: config.text("source"), isAggregate, ...(init && { init: { name: init } }) });
	const args = config.list("arguments") ?? [];
	const checked = config.with({ has_customized_emit: ownEmit });
	if (!isAggregate || args.some((argument) => (argument as UserFunctionArgument)?.name === DELTA)) return checked;
	return checked.with({ arguments: [...args, { name: DELTA, type: "int8" }] });
}

/** Throws unless a statement gives a lambda that does not call itself, and writes it down as it is kept. */
export function checkSql(config: FunctionConfig, context: QueryContext): FunctionConfig {
	if (config.text("type") !== "sql") return config;
	const name = config.text("name");
	const statement = parseStatement(config.needed("query"));
	const { body: lambda = undefined } = statement.kind === "create_function" ? statement : {};
	const invalid = (problem: string): DbError => new DbError("UNSUPPORTED_METHOD", problem);
	if (lambda?.kind !== "function") throw invalid(`Expected function, got: ${lambda ? formatNode(lambda) : config.text("query")}`);
	if (lambda.args.length !== 2) throw invalid("Lambda must have arguments and body");
	const [parameters, body] = lambda.args;
	if (parameters!.kind !== "function") throw invalid("Lambda must have valid arguments");
	const names = new Set<string>();
	for (const parameter of parameters!.args) {
		if (parameter.kind !== "identifier") throw invalid("Lambda argument must be identifier");
		const parameterName = parameter.parts.join(".");
		if (names.has(parameterName)) throw invalid(`Identifier ${parameterName} already used as function parameter`);
		names.add(parameterName);
	}
	walk(body!, (node) => {
		if (node !== body && node.kind === "function" && (node as { name?: string }).name === name) {
			throw new DbError("CANNOT_CREATE_RECURSIVE_FUNCTION", "You cannot create recursive function");
		}
		return true;
	});
	const { orReplace, ifNotExists, ...kept } = statement as Extract<typeof statement, { kind: "create_function" }>;
	normalizeFunctionNames(kept, new QueryRewriteContext(context));
	return config.with({ query: formatNode(kept, { multiline: true }) });
}

export function checkNotBuiltIn(name: string): void {
	const kind = builtInKind(name);
	if (kind) throw new DbError("FUNCTION_ALREADY_EXISTS", `The ${kind} '${name}' already exists`);
}

function checkedArgument(argument: unknown): UserFunctionArgument {
	if (typeof argument !== "object" || argument === null) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Invalid argument, `arguments` are expected to contain 'name' and 'type' information.");
	}
	const { name, type } = argument as Record<string, unknown>;
	if (name === undefined || type === undefined) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Invalid argument, missing argument 'name or 'type'.");
	}
	try {
		parseType(String(type));
	} catch (error) {
		if (error instanceof DbError && error.codeName === "UNKNOWN_TYPE") error.addMessage(`Invalid argument type '${String(name)}'`);
		throw error;
	}
	return { name: String(name), type: String(type) };
}

function checkedArguments(config: FunctionConfig): UserFunctionArgument[] {
	const list = config.list("arguments");
	if (!list) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Missing argument definition.");
	try {
		if (list.length === 0) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Empty input argument is not supported.");
		return list.map(checkedArgument);
	} catch (error) {
		throw new DbError("INCORRECT_DATA", `Invalid UDF config: ${(error as Error).message}`);
	}
}

type Payload<Kind extends UserFunction> = Omit<Kind, "name" | "arguments" | "returnType">;

function codePayload(config: FunctionConfig, language: CodeFunction["language"], context: QueryContext): Payload<CodeFunction> {
	const source = config.needed("source");
	const isAggregate = config.flag("is_aggregation");
	const ownEmit = config.flag("has_customized_emit");
	const common = { language, source, isAggregate, ...(ownEmit && { ownEmit }) };
	if (language === "javascript") return common;
	const name = config.text("init_function_name");
	const parameters = config.text("init_function_parameters");
	const collection = config.text("named_collection");
	const invalid = (problem: string): DbError => new DbError("BAD_ARGUMENTS", problem);
	if (!name && (parameters || collection)) {
		throw invalid("'init_function_parameters' and 'named_collection' require 'init_function_name' to be configured");
	}
	if (parameters && collection) {
		throw invalid("'init_function_parameters' and 'named_collection' are mutually exclusive, configure only one parameter source");
	}
	if (collection) context.engine.access?.checkNamedCollection(collection, context);
	if (collection && !context.engine.namedCollections.find(collection)) throw invalid(`Named collection '${collection}' does not exist`);
	const init = { name, ...(parameters && { parameters }), ...(collection && { collection }) };
	return { ...common, usesNumpy: config.flag("numpy_optimize_enable"), ...(name && { init }) };
}

/** Says what is wrong with an address, a byte string. */
function urlProblem(url: string): string | undefined {
	if (/[^!-~]/.test(url)) return "URI contains invalid characters";
	if (/%(?![0-9a-f]{2})/i.test(url)) return "URI encoding: not a hex digit";
	if (/^([a-z][a-z0-9+.-]*:)?\/\/([^/?#]*@)?\[[^\]/?#]*([/?#]|$)/i.test(url)) return "unterminated IPv6 address";
	try {
		urlParts(url);
	} catch (error) {
		return (error as Error).message.replace(/^Bad URI syntax: /, "");
	}
	return undefined;
}

function remotePayload(config: FunctionConfig): Payload<RemoteFunction> {
	const method = config.text("auth_method", "none");
	if (method !== "none" && method !== "auth_header") {
		throw new DbError("BAD_ARGUMENTS", `Wrong 'auth_method' expected 'none' or 'auth_header' actual ${method}`);
	}
	const auth = { name: config.text("auth_context.key_name"), value: config.text("auth_context.key_value") };
	if (method === "auth_header" && !(auth.name && auth.value)) {
		throw new DbError("BAD_ARGUMENTS", "'auth_header' auth_method requires 'key_name' and 'key_value' in 'auth_context'");
	}
	const url = config.needed("url");
	const problem = urlProblem(url);
	if (problem) throw new DbError("BAD_ARGUMENTS", `Invalid url for remote UDF, msg: ${problem}`);
	return {
		language: "remote",
		url,
		...(method === "auth_header" && { auth }),
		readTimeout: config.count("command_read_timeout", 10_000),
		executionTimeout: config.count("command_execution_timeout", 10_000),
	};
}

function executablePayload(config: FunctionConfig, { engine, settings }: QueryContext): Payload<ExecutableFunction> {
	const executeDirect = config.flag("execute_direct", true);
	const folder = engine.scripts?.folder ?? "/user_scripts";
	// Proton loses the options that stand behind the name of the program.
	const [command] = executeDirect ? config.needed("command").split(" ") : [];
	if (command !== undefined) {
		const invalid = (problem: string): DbError =>
			new DbError("UNSUPPORTED_METHOD", `Executable file ${command} ${problem} user scripts folder ${encodeUtf8(folder)}/`);
		if (!`${normalPath(`${folder}/${decodeUtf8(command)}`)}/`.startsWith(`${folder}/`)) throw invalid("must be inside");
		if (!engine.scripts?.exists(decodeUtf8(command))) throw invalid("does not exist inside");
	}
	const longest = settings.number("max_execution_time");
	const executionTimeout = config.count("max_command_execution_time", 10);
	return {
		language: "executable",
		command: command === undefined ? "" : `${encodeUtf8(folder)}/${command}`,
		format: config.text("format", "ArrowStream"),
		sendsChunkHeader: config.flag("send_chunk_header"),
		poolSize: config.count("pool_size", 1),
		terminationTimeout: config.count("command_termination_timeout", 0),
		executionTimeout: longest > 0 ? Math.min(longest, executionTimeout) : executionTimeout,
		readTimeout: config.count("command_read_timeout", 10_000),
		writeTimeout: config.count("command_write_timeout", 10_000),
		executeDirect,
	};
}

/** The function itself. Code and SQL must have been checked before. */
export function definitionFrom(config: FunctionConfig, name: string, context: QueryContext): UserFunction {
	try {
		const type = config.needed("type");
		const language = languages.find((one) => one === type);
		if (!language) throw new DbError("LOGICAL_ERROR", `Unknown UDF type: ${type}`);
		if (language === "sql") return { language, name, query: config.needed("query") } satisfies SqlFunction;
		const payload =
			language === "executable"
				? executablePayload(config, context)
				: language === "remote"
					? remotePayload(config)
					: codePayload(config, language, context);
		return { name, arguments: checkedArguments(config), returnType: config.needed("return_type"), ...payload };
	} catch (error) {
		throw error instanceof DbError ? error.addMessage(`save UDF ${name} to MetaStore failed`) : error;
	}
}
