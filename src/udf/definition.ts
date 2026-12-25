import { decodeUtf8 } from "../common/bstr.ts";
import { quoteString } from "../parser/index.ts";
import type { DefinitionHistory } from "../storage/definition-history.ts";

export interface UserFunctionArgument {
	readonly name: string;
	readonly type: string;
}

interface Typed {
	readonly name: string;
	readonly arguments: readonly UserFunctionArgument[];
	readonly returnType: string;
}

/** `CREATE FUNCTION name AS (x) -> …` */
export interface SqlFunction {
	readonly language: "sql";
	readonly name: string;
	/** The whole statement. */
	readonly query: string;
}

/** A function in JavaScript or Python. */
export interface CodeFunction extends Typed {
	readonly language: "javascript" | "python";
	readonly source: string;
	/** The last argument of these is `_tp_delta`: 1 for a row, and -1 for one that is taken back. */
	readonly isAggregate: boolean;
	/** An aggregate function that says itself when it has results. */
	readonly ownEmit?: boolean;
	/** A function in the source that is called once before all others. */
	readonly init?: {
		readonly name: string;
		readonly parameters?: string;
		/** Has the parameters under `init_function_parameters`. */
		readonly collection?: string;
	};
	readonly usesNumpy?: boolean;
}

/** A function that another server computes. */
export interface RemoteFunction extends Typed {
	readonly language: "remote";
	readonly url: string;
	/** A header that goes along. */
	readonly auth?: { readonly name: string; readonly value: string };
	/** Milliseconds. */
	readonly readTimeout: number;
	readonly executionTimeout: number;
}

/** A program that gets the arguments on its standard input. */
export interface ExecutableFunction extends Typed {
	readonly language: "executable";
	/** Below the folder of the scripts. */
	readonly command: string;
	readonly args: readonly string[];
	readonly format: string;
	readonly sendsChunkHeader: boolean;
	readonly poolSize: number;
	/** Seconds. */
	readonly terminationTimeout: number;
	readonly executionTimeout: number;
	/** Milliseconds. */
	readonly readTimeout: number;
	readonly writeTimeout: number;
	readonly executeDirect: boolean;
}

export type UserFunction = SqlFunction | CodeFunction | RemoteFunction | ExecutableFunction;

export const isAggregate = (definition: UserFunction): boolean => "isAggregate" in definition && definition.isAggregate;

/** The statement that makes a function, as `SHOW CREATE FUNCTION` has it. */
export function statementOf(definition: UserFunction): string {
	if (definition.language === "sql") return definition.query;
	const { name, language, returnType } = definition;
	const args = definition.arguments.map((argument) => `${argument.name} ${argument.type}`).join(", ");
	if (language === "remote") {
		const { url, auth, executionTimeout } = definition;
		return [
			`CREATE OR REPLACE REMOTE FUNCTION ${name}(${args}) RETURNS ${returnType}`,
			`URL '${url}'`,
			`AUTH_METHOD '${auth ? "auth_header" : "none"}'`,
			...(auth ? [`AUTH_HEADER '${auth.name}'`, `AUTH_KEY '${auth.value}'`] : []),
			`EXECUTION_TIMEOUT ${executionTimeout}`,
			"",
		].join("\n");
	}
	const kind = isAggregate(definition) ? "AGGREGATE FUNCTION" : "FUNCTION";
	const source = language === "executable" ? "" : definition.source;
	const statement = `CREATE OR REPLACE ${kind} ${name}(${args}) RETURNS ${returnType} LANGUAGE ${language.toUpperCase()} AS $$${source}$$`;
	const init = language === "executable" ? undefined : definition.init;
	if (!init) return statement;
	const settings = [
		`init_function_name = ${quoteString(init.name)}`,
		...(init.collection ? [`named_collection = ${quoteString(init.collection)}`] : []),
		...(init.parameters ? [`init_function_parameters = ${quoteString(init.parameters)}`] : []),
	];
	return `${statement}\nSETTINGS ${settings.join(", ")}`;
}

/** A function with its history, as requests to the server get it. */
export function describeFunction(definition: UserFunction, history: Omit<DefinitionHistory, "versions">, modified: Modified): object {
	const text = decodeUtf8;
	return {
		name: text(definition.name),
		return_type: definition.language === "sql" ? "" : text(definition.returnType),
		created_at: history.created,
		last_modified_at: modified.modified,
		created_by: text(history.createdBy),
		last_modified_by: text(modified.modifiedBy),
		arguments: definition.language === "sql" ? [] : definition.arguments.map(({ name, type }) => ({ name: text(name), type: text(type) })),
		type: definition.language,
		...describePayload(definition),
	};
}

export interface Modified {
	/** Milliseconds since 1970. */
	readonly modified: number;
	readonly modifiedBy: string;
}

function describePayload(definition: UserFunction): object {
	const text = decodeUtf8;
	switch (definition.language) {
		case "sql":
			return { query: text(definition.query) };
		case "executable":
			return {
				format: text(definition.format),
				command: text(definition.command),
				command_arguments: definition.args.map(text),
				command_termination_timeout_seconds: definition.terminationTimeout,
				command_read_timeout_milliseconds: definition.readTimeout,
				command_write_timeout_milliseconds: definition.writeTimeout,
				max_command_execution_time_seconds: definition.executionTimeout,
				pool_size: definition.poolSize,
				is_executable_pool: true,
				send_chunk_header: definition.sendsChunkHeader,
				execute_direct: definition.executeDirect,
			};
		case "remote": {
			const { url, auth, readTimeout } = definition;
			return {
				url: text(url),
				command_read_timeout_milliseconds: readTimeout,
				...(auth && { auth_method: "auth_header", auth_context: { auth_header: text(auth.name), auth_value: text(auth.value) } }),
			};
		}
		default: {
			const { source, init, language } = definition;
			return {
				source: text(source),
				is_aggregation: definition.isAggregate,
				...(language === "python" && { numpy_optimize_enable: definition.usesNumpy ?? false }),
				...(init && { init_function_name: text(init.name) }),
				...(init?.parameters && { init_function_parameters: text(init.parameters) }),
				...(init?.collection && { named_collection: text(init.collection) }),
			};
		}
	}
}
