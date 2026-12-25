import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { encodeUtf8 } from "../common/bstr.ts";
import { VERSION } from "../common/version.ts";
import { LocalEngine } from "../engine.ts";
import { formatOfFile } from "../formats/index.ts";
import { backQuoteIfNeeded, quoteString } from "../parser/index.ts";
import { databaseDefinition } from "../storage/catalog.ts";
import { DiskFiles } from "../storage/disk-files.ts";
import { NodeScripts } from "../storage/node-scripts.ts";
import { setServerTimeZone } from "../types/index.ts";
import {
	clientConfig,
	clientSettings,
	endWith,
	refuseArguments,
	runnerOptions,
	runTexts,
	splitArguments,
	terminalOptions,
} from "./client.ts";
import { runInteractive, showVersion } from "./interactive.ts";
import { LocalLink } from "./local-link.ts";
import { commonOptions, describeOptions, type GivenOptions, localOptions, readOptions, settingOptions } from "./options.ts";
import { NativeRemotes } from "./remotes.ts";
import { print, printError } from "./result-output.ts";
import { QueryRunner } from "./runner.ts";
import { clientFormatServices } from "./schema-files.ts";
import { StandardInput } from "./stdin.ts";

/** `timeplus-ts local`: queries without a server, with an engine of its own that is gone in the end unless it has a folder. */

const DATABASE = "_local";

/** The stream that the options describe, whose rows come from a file or from the standard input, which is kept in `scratch`. */
async function streamOfOptions(options: GivenOptions, input: StandardInput, scratch: string): Promise<string> {
	const given = (name: string): string | undefined => {
		const text = options.get(name)?.at(-1);
		return text === undefined ? undefined : encodeUtf8(text);
	};
	const [structure, file] = [given("structure"), given("file")];
	if (structure === undefined && file === undefined) return "";
	let source = file;
	if (file === undefined || file === "-") {
		source = join(scratch, "stdin");
		await writeFile(source, input);
	}
	const format = given("input-format") ?? (source === file && file !== undefined ? formatOfFile(file) : undefined) ?? "TSV";
	const columns = structure === undefined || structure === "auto" ? "" : `(${structure}) `;
	const name = backQuoteIfNeeded(given("table") ?? "stream");
	return `CREATE STREAM ${name} ${columns}ENGINE = File(${backQuoteIfNeeded(format)}, ${quoteString(source!)});`;
}

export async function runLocal(args: readonly string[], input: StandardInput = new StandardInput()): Promise<number> {
	let options: GivenOptions;
	let parameters: ReadonlyMap<string, string>;
	try {
		const split = splitArguments(args);
		parameters = split.parameters;
		options = readOptions(split.common, [...localOptions, ...settingOptions()]);
	} catch (error) {
		return refuseArguments(error);
	}
	if (options.has("help")) {
		print(`${describeOptions("Main options", [...commonOptions, ...localOptions.filter((info) => !commonOptions.includes(info))])}\n`);
		return 0;
	}
	if (options.has("version") || options.has("version-clean")) {
		print(options.has("version") ? `proton local version ${VERSION}.\n` : VERSION);
		return 0;
	}
	const path = options.get("path")?.at(-1);
	const scratch = mkdtempSync(join(tmpdir(), "timeplus-local-"));
	const folder = path === undefined ? scratch : resolve(path);
	let engine: LocalEngine | undefined;
	let runner: QueryRunner | undefined;
	try {
		const config = clientConfig(options);
		const { texts, files, isBoth, ...rest } = runnerOptions(options, config, clientSettings(options, config), input, true);
		const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		setServerTimeZone(timeZone);
		const level = options.get("logger.level")?.at(-1) ?? options.get("log-level")?.at(-1);
		engine = new LocalEngine({
			files: DiskFiles.alone(folder),
			disks: {
				open: (path) => new DiskFiles(path),
				customFolder: config.string("custom_local_disks_base_directory") || join(folder, "disks"),
			},
			userFiles: { files: new DiskFiles("/"), root: "", folder: encodeUtf8(process.cwd()), anywhere: true },
			web: { fetch, streamsBodies: true },
			remotes: new NativeRemotes({ config }),
			scripts: new NodeScripts(join(folder, "user_scripts")),
			timeZone,
			...(level !== undefined && {
				log: (kind, source, message) => printError(`<${kind[0]!.toUpperCase()}${kind.slice(1)}> ${source}: ${message}\n`),
			}),
		});
		engine.settings.services = clientFormatServices(config.string("format_schema_path") || join(folder, "format_schemas"));
		await engine.start();
		const displayName = config.string("display_name", hostname());
		if (!engine.catalog.database(DATABASE)) engine.catalog.createDatabase(databaseDefinition(DATABASE, "Memory"));
		const link = new LocalLink(engine, encodeUtf8(displayName), DATABASE);
		runner = new QueryRunner({ ...rest, link, parameters: new Map(parameters), externalTables: [], writeLog: undefined });
		if (rest.isInteractive) showVersion("local");
		const stream = await streamOfOptions(options, input, scratch);
		if (stream !== "") await runner.run(stream);
		if (!rest.isInteractive) {
			await runTexts(runner, texts, files, input);
			if (!isBoth) return 0;
			runner = new QueryRunner({ ...runner.options, isInteractive: true });
		}
		const own = engine;
		const another = async () => new LocalLink(own, link.displayName, DATABASE);
		return await runInteractive(runner, terminalOptions(runner, options, config, { display_name: displayName }, another));
	} catch (error) {
		return endWith(error);
	} finally {
		runner?.options.progress.close();
		await engine?.stop();
		rmSync(scratch, { recursive: true, force: true });
	}
}
