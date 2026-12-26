import { existsSync } from "node:fs";
import { cliName } from "../cli-name.ts";
import { homedir } from "node:os";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { Settings, settingInfo } from "../common/settings.ts";
import { VERSION } from "../common/version.ts";
import { loadConfig } from "../server/config/load.ts";
import { Configuration } from "../server/config/node.ts";
import { parseXml } from "../server/config/xml.ts";
import { setServerTimeZone } from "../types/index.ts";
import { SystemFailure } from "./errors.ts";
import { type ExternalTable, externalTableOf } from "./external-tables.ts";
import { isExit, readQueries, runInteractive, showVersion, type TerminalOptions } from "./interactive.ts";
import { type Address, type ServerLink, TcpLink, type TcpLinkOptions } from "./link.ts";
import {
	BadArguments,
	boolOf,
	clientOptions,
	commonOptions,
	describeOptions,
	type GivenOptions,
	hostOptions,
	readOptions,
	settingOptions,
	tableOptions,
} from "./options.ts";
import { print, printError } from "./result-output.ts";
import { QueryRunner } from "./runner.ts";
import { clientFormatServices } from "./schema-files.ts";
import { StandardInput } from "./stdin.ts";
import { EventsPrinter, ProgressLine, progressMode } from "./terminal.ts";
import { ClientTls } from "./tls.ts";

/** `timeplus-ts client`, which does what `proton client` does. */

const DEFAULT_PORT = 8463;
const DEFAULT_SECURE_PORT = 9440;

/** Arguments by what they are for. Some options come several times and then in groups. */
export interface SplitArguments {
	readonly common: readonly string[];
	/** Options behind each `--external`. */
	readonly external: readonly (readonly string[])[];
	/** Each `--host` with the `--port` behind it. */
	readonly hosts: readonly (readonly string[])[];
	/** `--param_name=value` */
	readonly parameters: ReadonlyMap<string, string>;
}

export function splitArguments(args: readonly string[]): SplitArguments {
	const common: string[] = [];
	const external: string[][] = [];
	const hosts: string[][] = [];
	const parameters = new Map<string, string>();
	let inExternal = false;
	const queue = [...args];
	const lastOf = (groups: string[][]): string[] => {
		if (groups.length === 0) groups.push([]);
		return groups.at(-1)!;
	};
	for (let argument = queue.shift(); argument !== undefined; argument = queue.shift()) {
		const parameter = /^--param_([^=]*)(?:=([\s\S]*))?$/.exec(argument);
		if (argument === "--external") {
			inExternal = true;
			external.push([]);
		} else if (inExternal && /^--(file|name|format|structure|types)(=|$)/.test(argument)) {
			lastOf(external).push(argument);
			if (!argument.includes("=") && queue.length > 0) lastOf(external).push(queue.shift()!);
		} else if (/^(--host(=|$)|-h)/.test(argument) && !argument.startsWith("-help")) {
			inExternal = false;
			hosts.push([argument]);
			if (/^(--host|-h)$/.test(argument) && queue.length > 0) hosts.at(-1)!.push(queue.shift()!);
		} else if (/^--port(=|$)/.test(argument)) {
			inExternal = false;
			if (hosts.length === 0 || hosts.at(-1)!.some((one) => one.startsWith("--port"))) hosts.push([]);
			const group = hosts.at(-1)!;
			group.push(argument);
			if (argument === "--port" && queue.length > 0) group.push(queue.shift()!);
		} else if (parameter) {
			inExternal = false;
			const [, name = "", given] = parameter;
			const value = given ?? queue.shift();
			if (value === undefined) throw new DbError("BAD_ARGUMENTS", "Parameter requires value");
			if (name === "") throw new DbError("BAD_ARGUMENTS", "Parameter name cannot be empty");
			parameters.set(encodeUtf8(name), encodeUtf8(value));
		} else {
			inExternal = false;
			common.push(argument);
		}
	}
	return { common, external, hosts, parameters };
}

/** The settings of the client: those of its configuration and the ones that were given as options. */
export function clientSettings(options: GivenOptions, config: Configuration): Settings {
	const settings = new Settings();
	for (const { name } of settingOptions()) {
		const value = options.get(name)?.at(-1);
		if (value !== undefined) settings.set(name, encodeUtf8(value));
		else if (config.has(name) && settingInfo(name)) settings.set(name, encodeUtf8(config.string(name)));
	}
	settings.services = clientFormatServices(config.string("format_schema_path") || ".");
	return settings;
}

/** The first of the usual places that has a configuration. */
export function clientConfig(options: GivenOptions): Configuration {
	const given = options.get("config-file")?.at(-1) ?? options.get("config")?.at(-1);
	const places = given === undefined ? ["./proton-client", `${homedir()}/.proton-client/config`, "/etc/proton-client/config"] : [];
	const usual = places.flatMap((place) => ["xml", "yaml", "yml"].map((ending) => `${place}.${ending}`)).find((path) => existsSync(path));
	const path = given ?? usual;
	return new Configuration(path === undefined ? parseXml("<config/>") : loadConfig(path));
}

const lastOption = (options: GivenOptions, name: string): string | undefined => options.get(name)?.at(-1);

/** Everything that a runner has to know apart from where the queries go. */
export function runnerOptions(options: GivenOptions, config: Configuration, settings: Settings, input: StandardInput, isLocal: boolean) {
	const given = (name: string): string | undefined => lastOption(options, name);
	const has = (name: string): boolean => options.has(name) || config.string(name) !== "";
	const texts = options.get("query") ?? [];
	const files = options.get("queries-file") ?? [];
	const isInteractive =
		input.isTerminal &&
		(options.has("interactive") || (texts.length === 0 && files.length === 0 && !options.has("file") && !options.has("structure")));
	const isBoth = isInteractive && texts.length + files.length > 0;
	const format = given(isLocal ? "output-format" : "format") ?? given("format") ?? (config.string("format") || undefined);
	const usual = isInteractive && !isBoth ? "PrettyCompact" : "TabSeparated";
	const delay = Number(given("profile-events-delay-ms") ?? 0);
	return {
		texts,
		files,
		isBoth,
		settings,
		isInteractive: isInteractive && !isBoth,
		isMultiquery: isLocal ? !isInteractive || isBoth || has("multiquery") : has("multiquery") || files.length > 0,
		format: options.has("vertical") ? "Vertical" : encodeUtf8(format ?? usual),
		isDefaultFormat: format === undefined && !options.has("vertical"),
		insertFormat: isLocal ? "Values" : config.string("insert_format", "Values"),
		insertBlockSize: settings.number("max_insert_block_size"),
		isLocal,
		echoes: options.has("echo"),
		ignoresErrors: options.has("ignore-error"),
		printsTime: options.has("time"),
		isTest: options.has("testmode"),
		pager: given("pager") ?? config.string("pager"),
		queryId: given("query_id") === undefined ? undefined : encodeUtf8(given("query_id")!),
		progress: new ProgressLine(progressMode(given("progress") ?? "default"), isInteractive),
		events: options.has("print-profile-events") ? new EventsPrinter(delay) : undefined,
		input,
	};
}

function readFile(path: string): string {
	try {
		return readQueries(path);
	} catch (error) {
		throw new SystemFailure("FILE_DOESNT_EXIST", `Cannot open file ${encodeUtf8(path)}`, error as NodeJS.ErrnoException);
	}
}

/** Runs what the options have, or what comes from the standard input. */
export async function runTexts(
	runner: QueryRunner,
	texts: readonly string[],
	files: readonly string[],
	input: StandardInput,
): Promise<void> {
	if (files.length > 0) {
		for (const file of files) {
			if (!(await runner.run(readFile(file)))) return;
		}
		return;
	}
	let text = encodeUtf8(texts.at(-1) ?? "");
	if (texts.length === 0) {
		const parts: Uint8Array[] = [];
		for await (const part of input) parts.push(part);
		text = bytesToString(Buffer.concat(parts));
	}
	if (!isExit(text)) await runner.run(text);
}

/** Prints what is wrong with the arguments. */
export function refuseArguments(error: unknown): number {
	if (error instanceof BadArguments) {
		printError(`Bad arguments: ${encodeUtf8(error.message)}\n`);
		return 36;
	}
	printError(`${toDbError(error).display()}\n`);
	return 1;
}

/** Prints an error that ends the program, and gives the number that the program ends with. */
export function endWith(error: unknown): number {
	if (error instanceof BadArguments) return refuseArguments(error);
	const failure = toDbError(error);
	printError(`${failure.display()}\n\n`);
	return failure.code || -1;
}

async function openAnother(options: TcpLinkOptions): Promise<ServerLink> {
	const link = new TcpLink(options);
	await link.open();
	return link;
}

/** What a terminal needs. The words in braces of the prompt are replaced by `names`. */
export function terminalOptions(
	runner: QueryRunner,
	options: GivenOptions,
	config: Configuration,
	names: Readonly<Record<string, string | number>>,
	openLink: (() => Promise<ServerLink>) | undefined,
): TerminalOptions {
	const { display_name: displayName = "" } = names;
	const key = config.keys("prompt_by_server_display_name").find((one) => one !== "default" && String(displayName).includes(one));
	const prompt = config.string(`prompt_by_server_display_name.${key ?? "default"}`, "{display_name} :) ");
	const historyFile = lastOption(options, "history_file") ?? (config.string("history_file") || undefined);
	return {
		prompt: encodeUtf8(prompt.replace(/\{(\w+)\}/g, (text, name: string) => String(names[name] ?? text)).replaceAll("\\e", "\x1b")),
		historyFile,
		isMultiline: options.has("multiline"),
		isColoured: boolOf(lastOption(options, "highlight") ?? config.string("highlight", "1")),
		suggestions: options.has("disable_suggestion") ? undefined : Number(lastOption(options, "suggestion_limit") ?? 10000),
		openLink,
		showsWarnings: !options.has("no-warnings"),
		runFile: (path) => runner.run(readFile(path)),
	};
}

function addressesOf(groups: SplitArguments["hosts"], config: Configuration, isSecure: boolean): Address[] {
	const host = config.string("host", "localhost");
	const usualPort = isSecure ? config.number("tcp_port_secure", DEFAULT_SECURE_PORT) : config.number("tcp_port", DEFAULT_PORT);
	const port = config.number("port", usualPort);
	if (groups.length === 0) return [{ host, port }];
	return groups.map((group) => {
		const options = readOptions(group, hostOptions);
		return { host: options.get("host")?.[0] ?? host, port: Number(options.get("port")?.[0] ?? port) };
	});
}

/** Asks whoever runs the client a question that is answered with `y` or `n`. */
const askPerson =
	(input: StandardInput) =>
	(question: string): Promise<boolean> => {
		print(encodeUtf8(question));
		return input.readsYes();
	};

const helpText = (): string =>
	[
		`Usage: ${cliName} client [options]\n`,
		describeOptions("Main options", [...clientOptions.filter((info) => commonOptions.includes(info) || info.help !== "")]),
		describeOptions("External tables options", tableOptions),
		describeOptions("Hosts and ports options", hostOptions),
		"In addition, --param_name=value can be specified for substitution of parameters for parametrized queries.\n",
		"All settings can be given as options too, for example --max_threads=4.\n",
	].join("\n");

export async function runClient(args: readonly string[], input: StandardInput = new StandardInput()): Promise<number> {
	let options: GivenOptions;
	let split: SplitArguments;
	try {
		// A following value keeps the native -h HOST syntax.
		split = splitArguments(args.length === 1 && args[0] === "-h" ? ["--help"] : args);
		options = readOptions(split.common, [...clientOptions, ...settingOptions()]);
	} catch (error) {
		return refuseArguments(error);
	}
	if (options.has("help")) {
		print(`${helpText()}\n`);
		return 0;
	}
	if (options.has("version")) {
		print(`proton client version ${VERSION}.\n`);
		return 0;
	}
	if (options.has("version-clean")) {
		print(VERSION);
		return 0;
	}
	const externalTables: ExternalTable[] = [];
	let config: Configuration;
	let settings: Settings;
	try {
		config = clientConfig(options);
		settings = clientSettings(options, config);
		for (const group of split.external) externalTables.push(externalTableOf(readOptions(group, tableOptions)));
	} catch (error) {
		// The tables have numbers in messages.
		if (externalTables.length === split.external.length) return refuseArguments(error);
		printError(`${toDbError(error).display()}\nTable №${externalTables.length}\n\n`.replace("№", encodeUtf8("№")));
		return toDbError(error).code;
	}
	let link: TcpLink | undefined;
	let runner: QueryRunner | undefined;
	try {
		const given = (name: string): string | undefined => lastOption(options, name);
		const parts = runnerOptions(options, config, settings, input, false);
		const { texts, files, isBoth, ...rest } = parts;
		const isCompressed = given("compression") ?? (config.string("compression") || undefined);
		const user = given("user") ?? config.string("user", "default");
		const isSecure = options.has("secure") || config.bool("secure");
		const linkOptions: TcpLinkOptions = {
			addresses: addressesOf(split.hosts, config, isSecure),
			user: encodeUtf8(user),
			password: encodeUtf8(given("password") ?? config.string("password")),
			database: encodeUtf8(given("database") ?? config.string("database")),
			quotaKey: encodeUtf8(given("quota_key") ?? config.string("quota_key")),
			isCompressed: isCompressed === undefined ? undefined : boolOf(isCompressed),
			connectTimeout: rest.settings.number("connect_timeout") * 1000,
			...(isSecure && { tls: new ClientTls(config, askPerson(input)) }),
		};
		link = new TcpLink(linkOptions);
		runner = new QueryRunner({ ...rest, link, parameters: new Map(split.parameters), externalTables, writeLog: undefined });
		if (rest.isInteractive) {
			showVersion("client");
			const { host, port } = link.address;
			const place = link.database === "" ? "" : `database ${link.database} at `;
			print(`Connecting to ${place}${host}:${port} as user ${encodeUtf8(user)}.\n`);
		}
		await link.open();
		if (!rest.settings.bool("use_client_time_zone") && link.timeZone !== "") setServerTimeZone(link.timeZone);
		if (rest.isInteractive) print(`Connected to proton server version ${link.version} revision ${link.revision}.\n\n`);
		else {
			await runTexts(runner, texts, files, input);
			const error = runner.serverError ?? runner.clientError;
			if (error) return error.code || -1;
			if (!isBoth) return 0;
			runner = new QueryRunner({ ...runner.options, isInteractive: true });
		}
		const { host, port } = link.address;
		const inPrompt = { host, port, user, display_name: decodeUtf8(link.displayName || host) };
		return await runInteractive(
			runner,
			terminalOptions(runner, options, config, inPrompt, () => openAnother(linkOptions)),
		);
	} catch (error) {
		return endWith(error);
	} finally {
		runner?.options.progress.close();
		link?.close();
	}
}
