import { encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import type { CreateFunctionQuery, KeyValuePair, SettingChange } from "../parser/ast.ts";
import { formatType } from "../parser/data-type.ts";
import { formatNode } from "../parser/index.ts";

/** What a function is made from, by `CREATE FUNCTION` as well as by a request to the server. */
export class FunctionConfig {
	readonly #values: Readonly<Record<string, unknown>>;

	/** All strings are byte strings. */
	constructor(values: Readonly<Record<string, unknown>>) {
		this.#values = values;
	}

	/** Takes an object that was read from JSON. */
	static fromJson(json: unknown): FunctionConfig {
		return new FunctionConfig(encodeStrings(json) as Record<string, unknown>);
	}

	#get(path: string): unknown {
		let value: unknown = this.#values;
		for (const key of path.split(".")) value = (value as Record<string, unknown> | undefined)?.[key];
		return value;
	}

	/** Parts of objects have names such as `auth_context.key_name`. */
	text(path: string, byDefault = ""): string {
		const value = this.#get(path);
		if (value === undefined || value === null) return byDefault;
		return typeof value === "object" ? JSON.stringify(value) : String(value);
	}

	needed(path: string): string {
		const value = this.text(path);
		if (value === "") throw new DbError("BAD_ARGUMENTS", `Missing '${path}' for user defined function `);
		return value;
	}

	flag(path: string, byDefault = false): boolean {
		const value = this.#get(path);
		if (value === undefined || value === null) return byDefault;
		return typeof value === "string" ? /^(true|yes|on|1)$/i.test(value) : Boolean(value);
	}

	count(path: string, byDefault: number): number {
		const value = this.#get(path);
		if (value === undefined || value === null) return byDefault;
		if (!/^\d+$/.test(String(value))) throw new DbError("BAD_ARGUMENTS", `Not a valid unsigned integer: ${String(value)}`);
		return Number(value);
	}

	/** Undefined if there is no such list. */
	list(path: string): readonly unknown[] | undefined {
		const value = this.#get(path);
		return Array.isArray(value) ? value : undefined;
	}

	has(path: string): boolean {
		return this.#get(path) !== undefined;
	}

	with(changes: Readonly<Record<string, unknown>>): FunctionConfig {
		return new FunctionConfig({ ...this.#values, ...changes });
	}
}

function encodeStrings(value: unknown): unknown {
	if (typeof value === "string") return encodeUtf8(value);
	if (Array.isArray(value)) return value.map(encodeStrings);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(Object.entries(value).map(([key, inner]) => [encodeUtf8(key), encodeStrings(inner)]));
}

const initSettings: ReadonlySet<string> = new Set(["init_function_name", "init_function_parameters", "named_collection"]);

/** `SETTINGS` of a Python function. */
function initConfig(settings: readonly SettingChange[]): Record<string, string> {
	const config: Record<string, string> = {};
	const rank = ({ name, isDefault }: SettingChange): number => (isDefault ? 0 : name.startsWith("param_") ? 1 : 2);
	for (const { name, value } of settings.toSorted((a, b) => rank(a) - rank(b))) {
		if (!initSettings.has(name)) {
			const known = [...initSettings].join(", ");
			throw new DbError("BAD_ARGUMENTS", `Unknown setting '${name}' for CREATE FUNCTION, supported settings: ${known}`);
		}
		if (value?.type !== "string") throw new DbError("BAD_ARGUMENTS", `Setting '${name}' for CREATE FUNCTION must be a string literal`);
		if (value.value !== "") config[name] = value.value;
	}
	return config;
}

function remoteConfig(pairs: readonly KeyValuePair[]): Record<string, unknown> {
	const values = new Map(
		pairs.map(({ key, value }) => [
			key,
			!Array.isArray(value) && value.kind === "literal" ? (value.value as { value: unknown }).value : "",
		]),
	);
	const method = values.get("auth_method") ?? "none";
	return {
		url: values.get("url"),
		auth_method: method,
		...(method === "auth_header" && { auth_context: { key_name: values.get("auth_header"), key_value: values.get("auth_key") } }),
		...(values.has("execution_timeout") && { command_execution_timeout: values.get("execution_timeout") }),
	};
}

/** The config that a statement stands for. `usesNumpy` is what the settings of the query say. */
export function configOf(query: CreateFunctionQuery, usesNumpy = false): FunctionConfig {
	const { name, language, body, remote, settings = [] } = query;
	if (settings.length > 0 && language !== "python") {
		throw new DbError("UNSUPPORTED", "SETTINGS clause in CREATE FUNCTION is only supported for Python UDFs");
	}
	if (body) return new FunctionConfig({ name, type: "sql", query: formatNode(query) });
	return new FunctionConfig({
		name,
		type: language,
		arguments: (query.arguments ?? []).map((argument) => ({ name: argument.name, type: formatType(argument.type) })),
		is_aggregation: query.aggregate ?? false,
		return_type: query.returnType && formatType(query.returnType),
		...(remote ? remoteConfig(remote) : { source: query.source, ...initConfig(settings) }),
		...(language === "python" && { numpy_optimize_enable: usesNumpy }),
	});
}
