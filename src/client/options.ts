import { encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { findHints, formatNames } from "../common/hints.ts";
import { allSettings } from "../common/settings.ts";

/** Options of a command line, read as Proton reads them. */

/** `flag` takes no value, `implicit` can go without one, `list` takes all that follow. */
type OptionKind = "flag" | "value" | "implicit" | "list";

export interface OptionInfo {
	readonly name: string;
	readonly short?: string;
	readonly kind: OptionKind;
	readonly help: string;
	/** Shown in the help. */
	readonly otherwise?: string;
	/** Throws if the value makes no sense. */
	readonly isValid?: (value: string) => boolean;
	/** The last one counts if it stands several times. */
	readonly isRepeatable?: boolean;
}

/** Something wrong with the options themselves. */
export class BadArguments extends Error {}

const isBool = (value: string): boolean => /^(on|yes|1|true|off|no|0|false)$/i.test(value);
const isNumber = (value: string): boolean => /^[+-]?\d+$/.test(value);
const isProgress = (value: string): boolean => /^(tty|on|1|true|yes|err|off|0|false|no|default)$/i.test(value);

export const boolOf = (value: string): boolean => /^(on|yes|1|true)$/i.test(value);

const flag = (names: string, help: string): OptionInfo => option(names, "flag", help);
const value = (names: string, help: string, more: Partial<OptionInfo> = {}): OptionInfo => option(names, "value", help, more);

function option(names: string, kind: OptionKind, help: string, more: Partial<OptionInfo> = {}): OptionInfo {
	const [name = "", short] = names.split(",");
	return { name, ...(short && { short }), kind, help, ...more };
}

export const commonOptions: readonly OptionInfo[] = [
	flag("help", "produce help message"),
	flag("version,V", "print version information and exit"),
	flag("version-clean", "print version in machine-readable format and exit"),
	value("config-file,C", "config-file path"),
	option("queries-file", "list", "file path with queries to execute; multiple files can be specified (--queries-file file1 file2...)"),
	value("database,d", "database"),
	value("history_file", "path to history file"),
	value("query,q", "query"),
	value("stage", "how far queries are run; they always run to their end", { otherwise: "complete" }),
	value("query_id", "query_id"),
	option(
		"progress",
		"implicit",
		"print the progress of queries: tty|on|1|true|yes, err (to stderr), off|0|false|no, default (only if interactive)",
		{
			otherwise: "default",
			isValid: isProgress,
		},
	),
	flag("disable_suggestion,A", "disable loading suggestion data"),
	flag("time,t", "print query execution time to stderr in non-interactive mode (for benchmarks)"),
	flag("echo", "in batch mode, print query before execution"),
	flag("verbose", "print query and other debugging info"),
	value("log-level", "log level"),
	value("server_logs_file", "put server logs into specified file"),
	flag("multiline,m", "multiline"),
	flag("multiquery,n", "multiquery"),
	value("suggestion_limit", "how many databases, tables and columns are suggested", { otherwise: "10000", isValid: isNumber }),
	value("format,f", "default output format"),
	flag("vertical,E", "vertical output format, same as --format=Vertical or FORMAT Vertical or \\G at end of command"),
	value("highlight", "enable or disable basic syntax highlight in interactive command line", { otherwise: "1", isValid: isBool }),
	flag("ignore-error", "do not stop processing in multiquery mode"),
	flag("stacktrace", "print stack traces of exceptions"),
	flag("hardware-utilization", "print hardware utilization information in progress bar"),
	flag("print-profile-events", "print the events that queries count"),
	value("profile-events-delay-ms", "delay between two prints of events (-1 - print only totals, 0 - print every single packet)", {
		otherwise: "0",
		isValid: isNumber,
	}),
	flag("interactive", "process queries-file or --query query and start interactive mode"),
	value("pager", "pipe all output into this command (less or similar)"),
	value("max_memory_usage_in_client", "memory limit of the client", { isValid: isNumber }),
];

export const clientOptions: readonly OptionInfo[] = [
	...commonOptions,
	value("config,c", "config-file path (another shorthand)"),
	flag("secure,s", "use TLS connection"),
	value("user,u", "user", { otherwise: "default" }),
	option("password", "implicit", "password"),
	flag("ask-password", "ask-password"),
	value("quota_key", "a string to differentiate quotas when the user has keyed quotas configured on server"),
	flag("testmode,T", "enable test hints in comments"),
	value("max_client_network_bandwidth", "the maximum speed of data exchange over the network in bytes per second", { isValid: isNumber }),
	value("compression", "enable or disable compression", { isValid: isBool }),
	value("opentelemetry-traceparent", "OpenTelemetry traceparent header as described by W3C Trace Context recommendation"),
	value("opentelemetry-tracestate", "OpenTelemetry tracestate header as described by W3C Trace Context recommendation"),
	flag("no-warnings", "disable warnings when client connects to server"),
];

export const localOptions: readonly OptionInfo[] = [
	...commonOptions,
	value("table,N", "name of the initial table"),
	value("structure,S", "structure of the initial table (list of column and type names)"),
	value("file", "path to file with data of the initial table (stdin if not specified)"),
	value("input-format", "input format of the initial table data"),
	value("output-format", "default output format"),
	value("logger.console", "log to console", { isValid: isBool }),
	value("logger.log", "log file name"),
	value("logger.level", "log level"),
	flag("no-system-tables", "do not attach system tables; they are always there"),
	value("path", "storage path; without it nothing is kept"),
];

/** Options behind `--external`. */
export const tableOptions: readonly OptionInfo[] = [
	value("file", "data file or - for stdin"),
	value("name", "name of the table", { otherwise: "_data" }),
	value("format", "data format", { otherwise: "TabSeparated" }),
	value("structure", "structure"),
	value("types", "types"),
];

export const hostOptions: readonly OptionInfo[] = [
	value("host,h", "server; several can be given, and the first one that answers is taken", { otherwise: "localhost" }),
	value("port", "port of the host before it", { isValid: isNumber }),
];

const settingOption = (name: string): OptionInfo => ({ name, kind: "value", help: "" });

/** All settings are options too. */
export const settingOptions = (): OptionInfo[] => Array.from(allSettings(), ({ name }) => settingOption(name));

/** What was given for each option, in the order in which it stood. */
export type GivenOptions = ReadonlyMap<string, readonly string[]>;

const quoted = (names: readonly string[]): string => {
	const all = names.map((name) => `'--${name}'`);
	return all.length < 3 ? all.join(", and ") : `${all.slice(0, -1).join(", ")}, and ${all.at(-1)}`;
};

/** Reads arguments. Unknown options and arguments that are none are errors. */
export function readOptions(args: readonly string[], options: readonly OptionInfo[], allowRepeated = false): Map<string, string[]> {
	const byName = new Map(options.map((info) => [info.name, info]));
	const byShort = new Map(options.flatMap((info) => (info.short ? [[info.short, info] as const] : [])));
	const given = new Map<string, string[]>();
	const free: string[] = [];
	const queue = [...args];
	let last: { info: OptionInfo; values: string[] } | undefined;

	const add = (info: OptionInfo, text: string | undefined): void => {
		const known = given.get(info.name);
		if (known && info.kind !== "list" && !allowRepeated && !(info.isRepeatable ?? false)) {
			throw new BadArguments(`option '--${info.name}' cannot be specified more than once`);
		}
		const values = allowRepeated ? [] : (known ?? []);
		given.set(info.name, values);
		last = undefined;
		if (text !== undefined) {
			if (info.kind === "flag") throw new BadArguments(`option '--${info.name}' does not take any arguments`);
			values.push(text);
			if (info.kind === "list") last = { info, values };
		} else if (info.kind === "value") {
			const next = queue.shift();
			if (next === undefined) throw new BadArguments(`the required argument for option '--${info.name}' is missing`);
			values.push(next);
		} else if (info.kind !== "flag") last = { info, values };
	};

	const findLong = (name: string, written: string): OptionInfo | undefined => {
		const like = options.filter(byName.has(name) ? (info) => info.name === name : (info) => info.name.startsWith(name));
		if (like.length < 2) return like[0];
		const names = [...new Set(like.map((info) => info.name))];
		// `verbose` is an option of the client and a setting, so nobody can use it.
		const matches = names.length === 1 ? `different versions of '--${names[0]}'` : quoted(names);
		throw new BadArguments(`option '${written}' is ambiguous and matches ${matches}`);
	};
	const unknown = (text: string): never => {
		const hints = findHints(
			text,
			[...options, ...tableOptions].map(({ name }) => `--${name}`),
		);
		const hint = hints.length > 0 ? `. Maybe you meant ${formatNames(hints)}` : "";
		throw new DbError("UNRECOGNIZED_ARGUMENTS", `Unrecognized option '${encodeUtf8(text)}'${hint}`);
	};

	while (queue.length > 0) {
		const argument = queue.shift()!;
		if (argument === "--") {
			free.push(...queue.splice(0));
		} else if (argument.startsWith("--")) {
			const equals = argument.indexOf("=");
			const name = argument.slice(2, equals < 0 ? undefined : equals);
			const info = findLong(name, argument) ?? unknown(argument);
			add(info, equals < 0 ? undefined : argument.slice(equals + 1));
		} else if (argument.startsWith("-") && argument !== "-") {
			// `-nmq text`: several letters, the last of which can take a value.
			for (let rest = argument.slice(1); rest !== ""; ) {
				const info = byShort.get(rest[0]!) ?? unknown(argument);
				rest = rest.slice(1);
				if (info.kind === "flag") add(info, undefined);
				else {
					add(info, rest === "" ? undefined : rest);
					rest = "";
				}
			}
		} else if (last && (last.info.kind === "list" || last.values.length === 0)) last.values.push(argument);
		else free.push(argument);
	}
	if (free.length > 0) throw new DbError("BAD_ARGUMENTS", "Positional options are not supported.");
	for (const [name, values] of given) {
		const { isValid } = byName.get(name)!;
		if (isValid && !values.every(isValid)) throw new BadArguments(`the argument for option '--${name}' is invalid`);
	}
	return given;
}

/** The part of the help that lists options. */
export function describeOptions(title: string, options: readonly OptionInfo[]): string {
	const lines = options.map(({ name, short, kind, help, otherwise }) => {
		const names = short ? `-${short} [ --${name} ]` : `--${name}`;
		const text = kind === "flag" ? names : `${names} arg${otherwise === undefined ? "" : ` (=${otherwise})`}`;
		return `  ${text.length > 34 ? `${text}\n${" ".repeat(36)}` : text.padEnd(34)}${help}`;
	});
	return `${title}:\n${lines.join("\n")}\n`;
}
