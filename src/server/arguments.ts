import { cliName } from "../cli-name.ts";
import { findHints, hintsSuffix } from "../common/hints.ts";

/** The arguments of `timeplus-ts server`. */

interface ServerOption {
	readonly name: string;
	readonly short?: string;
	/** What the value is called in the help; without it the option has none. */
	readonly value?: string;
	readonly help: string;
	/** The key of the configuration that it sets. */
	readonly key?: string;
}

const options: readonly ServerOption[] = [
	{ name: "help", short: "h", help: "show help and exit" },
	{ name: "version", short: "V", help: "show version and exit" },
	{ name: "config-file", short: "C", value: "<file>", help: "load configuration from a given file" },
	{ name: "log-file", short: "L", value: "<file>", help: "use given log file", key: "logger.log" },
	{ name: "errorlog-file", short: "E", value: "<file>", help: "use given log file for errors only", key: "logger.errorlog" },
	{ name: "pid-file", short: "P", value: "<file>", help: "use given pidfile" },
	{ name: "daemon", help: "Run application as a daemon." },
	{ name: "umask", value: "mask", help: "Set the daemon's umask (octal, e.g. 027)." },
	{ name: "pidfile", value: "path", help: "Write the process ID of the application to given file." },
];

const usage = `usage: 
${cliName} server [OPTION] [-- [ARG]...]
positional arguments can be used to rewrite config.xml properties, for 
example, --http_port=8010

`;

/** Breaks a text into lines that fit behind the names of the options. */
function linesOf(text: string, width: number): string[] {
	const lines = [""];
	for (const word of text.split(" ")) {
		if (lines.at(-1)!.length + word.length >= width) lines.push("");
		lines.push(`${lines.pop()}${word} `);
	}
	return lines.map((line, i) => (i === lines.length - 1 ? line.trimEnd() : line));
}

export function serverHelp(): string {
	const names = options.map(({ name, short, value = "" }) => {
		const shown = short ? `-${short}${value}, --${name}` : `--${name}`;
		return value === "" ? shown : `${shown}=${value}`;
	});
	const width = Math.max(...names.map(({ length }) => length)) + 2;
	const lines = options.map(({ help }, i) => names[i]!.padEnd(width) + linesOf(help, 78 - width).join(`\n${" ".repeat(width)}`));
	return `${usage}${lines.join("\n")}\n`;
}

/** Arguments that cannot be understood. */
export class ArgumentError extends Error {}

export interface ServerArguments {
	/** Options with their values, or with an empty text. */
	readonly given: ReadonlyMap<string, string>;
	/** Values for the configuration by their keys. */
	readonly overrides: Map<string, string>;
}

/** Names can be cut short as long as it is clear which one is meant. */
function findOption(name: string, isShort: boolean): ServerOption {
	const found = isShort ? options.filter(({ short }) => short === name) : options.filter((option) => option.name.startsWith(name));
	const exact = isShort ? found[0] : (options.find((option) => option.name === name) ?? found[0]);
	if (!exact) {
		const known = options.map((option) => option.name);
		const isValue = /[._]|^path$/.test(name);
		const advice = isValue
			? `. Values for the configuration come after --, as in: ${cliName} server -- --${name}=<value>`
			: hintsSuffix(isShort ? [] : findHints(name, known, 1, 3));
		throw new ArgumentError(`Unknown option specified: ${name}${advice}`);
	}
	if (found.length > 1 && (isShort || exact.name !== name)) throw new ArgumentError(`Ambiguous option specified: ${name}`);
	return exact;
}

/** Reads the options, and behind `--` the values for the configuration as `--key=value` or `--key value`. */
export function readServerArguments(args: readonly string[]): ServerArguments {
	const given = new Map<string, string>();
	const overrides = new Map<string, string>();
	const end = args.indexOf("--");
	const own = end < 0 ? args : args.slice(0, end);
	for (let i = 0; i < own.length; i++) {
		const [, long, longValue, short, shortValue] = /^(?:--([^=:]+)(?:[=:](.*))?|-([^-])(.*))$/s.exec(own[i]!) ?? [];
		if (long === undefined && short === undefined) {
			const isFile = /\.(xml|ya?ml)$/.test(own[i]!);
			const advice = isFile ? `. The file for the configuration is given as --config-file=${own[i]}` : "";
			throw new ArgumentError(`Unexpected argument: ${own[i]}${advice}`);
		}
		const { name, value, key } = findOption(long ?? short!, long === undefined);
		let text = long === undefined ? shortValue || undefined : longValue;
		if (value === undefined && text !== undefined) throw new ArgumentError(`Unexpected option argument: ${long ?? short}=${text}`);
		if (value !== undefined && text === undefined) {
			text = own[++i];
			if (text === undefined || text.startsWith("-")) throw new ArgumentError(`Missing option argument: ${name} requires ${value}`);
		}
		given.set(name, text ?? "");
		if (key) overrides.set(key, text!);
	}
	for (const rest = end < 0 ? [] : args.slice(end + 1); rest.length > 0; ) {
		const argument = rest.shift()!;
		const [, key, value] = /^--([^=]+)(?:=(.*))?$/s.exec(argument) ?? [];
		if (key === undefined) throw new ArgumentError(`Unexpected argument: ${argument}. After -- come values as in --logger.level=warning`);
		overrides.set(key, value ?? rest.shift() ?? "");
	}
	return { given, overrides };
}
