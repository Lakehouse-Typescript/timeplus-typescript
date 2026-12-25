import type { Column } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { type ByteSource, chooseCompressionMethod, decompressStream } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import { readBlocks } from "../../formats/read-blocks.ts";
import { createOutput, findFormat } from "../../formats/registry.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { inputParams } from "../../interpreter/input-params.ts";
import { formatSettingsFrom } from "../../serialization/index.ts";
import { bytesOf } from "../../storage/engines/file.ts";
import { checkUrl, Download, type HttpHeaders, urlParts } from "../../storage/http.ts";
import { relativePath } from "../../storage/user-files.ts";
import type { Options } from "../config.ts";
import type { DictionaryStructure } from "../structure.ts";
import { timeText } from "./queries.ts";
import { registerSource } from "./registry.ts";
import {
	type Blocks,
	DictionarySource,
	keyedHeader,
	type Loading,
	refuseExpressions,
	type SourceArguments,
	sourceContext,
} from "./source.ts";

const maxRows = 8192;

/** Reads rows in a format. Values that are left out become the defaults of their types. Errors name the `source`. */
async function* readFormat(format: string, header: Header, bytes: ByteSource, source: string, context: QueryContext): Blocks {
	const settings = formatSettingsFrom(context.settings);
	for await (const { block } of readBlocks(format, header, bytes, settings, { ...inputParams(context), maxRows, source })) yield block;
}

/** A file in the folder for files of the users. */
class FileSource extends DictionarySource {
	readonly description: string;
	readonly #path: string;
	readonly #format: string;
	readonly #args: SourceArguments;
	#modified = 0;

	constructor(args: SourceArguments) {
		super();
		const { config, structure, engine } = args;
		refuseExpressions(structure, "file");
		const path = config.sourceOptions.text("path");
		this.#format = config.sourceOptions.text("format");
		this.#path = decodeUtf8(path);
		this.#args = args;
		this.description = `File: ${path}, ${this.#format}`;
		const folder = `${engine.userFiles.folder}/`;
		if (this.#path.startsWith(folder) && !this.#path.split("/").includes("..")) return;
		throw new DbError("PATH_ACCESS_DENIED", `File path ${path} is not inside ${encodeUtf8(folder)}`);
	}

	override clone(): FileSource {
		const copy = new FileSource(this.#args);
		copy.#modified = this.#modified;
		return copy;
	}

	#modificationTime(): number {
		const { userFiles } = this.#args.engine;
		const path = relativePath(userFiles, this.#path);
		if (userFiles.files.exists(path)) return userFiles.files.modified(path);
		const reason = "errno: 2, strerror: No such file or directory";
		throw new DbError("FILE_DOESNT_EXIST", `Cannot open file ${encodeUtf8(this.#path)}, ${reason}: , ${reason}`);
	}

	async *loadAll(): Blocks {
		this.#modified = this.#modificationTime();
		const { engine, structure } = this.#args;
		const bytes = bytesOf(engine.userFiles, this.#path);
		yield* readFormat(this.#format, structure.sourceHeader, bytes, encodeUtf8(this.#path), sourceContext(this.#args));
	}

	override isModified(): boolean {
		return this.#modificationTime() !== this.#modified;
	}
}

interface HttpPlace {
	readonly url: string;
	readonly format: string;
	readonly headers: HttpHeaders;
}

function readHttpPlace(options: Options, { engine: { namedCollections } }: SourceArguments): HttpPlace {
	const name = options.text("name", "");
	const collection = name ? namedCollections.get(name) : undefined;
	const text = (key: string): string => options.text(key, collection?.get(key) ?? "");
	const [credentials] = options.inner("credentials");
	const [headers] = options.inner("headers");
	const user = credentials?.text("user", "") ?? "";
	let url = text("url");
	const endpoint = text("endpoint");
	if (url.endsWith("/") && endpoint.startsWith("/")) url = url.slice(0, -1);
	else if (!url.endsWith("/") && endpoint && !endpoint.startsWith("/")) url += "/";
	url = decodeUtf8(url + endpoint);
	if (user) url = url.replace(/^([a-z]+:\/\/)(?:[^/?#]*@)?/i, `$1${user}:${credentials!.text("password", "")}@`);
	return {
		url,
		format: text("format"),
		headers: (headers?.inner("header") ?? []).map((one) => [one.text("name", ""), one.text("value", "")] as const),
	};
}

/** Another server, which gets the keys that are looked up as the body of a request. */
class HttpSource extends DictionarySource {
	readonly description: string;
	readonly #args: SourceArguments;
	readonly #structure: DictionaryStructure;
	readonly #place: HttpPlace;
	readonly #updateField: string;
	readonly #updateLag: number;
	#updateTime = 0;

	constructor(args: SourceArguments) {
		super();
		const { config, structure, engine } = args;
		refuseExpressions(structure, "http");
		const { sourceOptions } = config;
		this.#args = args;
		this.#structure = structure;
		this.#place = readHttpPlace(sourceOptions, args);
		this.#updateField = sourceOptions.text("update_field", "");
		this.#updateLag = sourceOptions.number("update_lag", 1);
		const { url } = urlParts(this.#place.url);
		checkUrl(engine.web, url);
		this.description = encodeUtf8(url);
	}

	override clone(): HttpSource {
		const copy = new HttpSource(this.#args);
		copy.#updateTime = this.#updateTime;
		return copy;
	}

	async #read(header: Header, url: string, body?: Uint8Array): Promise<Blocks> {
		const context = sourceContext(this.#args);
		const { format, headers } = this.#place;
		const { web } = this.#args.engine;
		const download = new Download(url, { web, headers, settings: context.settings, ...(body && { body }) });
		await download.open();
		const method = chooseCompressionMethod(urlParts(url).path, "auto");
		return readFormat(format, header, method === "none" ? download : decompressStream(method, download), encodeUtf8(url), context);
	}

	loadAll(): Loading {
		return this.#read(this.#structure.sourceHeader, this.#place.url);
	}

	override loadUpdated(): Loading {
		const since = this.#updateTime;
		this.#updateTime = Date.now();
		if (since === 0) return this.loadAll();
		const time = timeText(since - this.#updateLag * 1000, this.#args.engine.timeZone);
		const { url } = this.#place;
		const query = `${encodeURIComponent(this.#updateField)}=${encodeURIComponent(time)}`;
		return this.#read(this.#structure.sourceHeader, `${url}${url.includes("?") ? "&" : "?"}${query}`);
	}

	override loadKeys(keys: readonly Column[]): Loading {
		const { keyHeader } = this.#structure;
		const { url, format } = this.#place;
		findFormat(format);
		const output = createOutput(format, keyHeader, formatSettingsFrom(sourceContext(this.#args).settings));
		output.write(new Block(keyHeader.map((column, i) => ({ ...column, column: keys[i]! }))));
		output.finish();
		return this.#read(keyedHeader(this.#structure), url, output.take());
	}

	override get canLoadKeys(): boolean {
		return true;
	}

	override get hasUpdateField(): boolean {
		return this.#updateField !== "";
	}
}

/** Programs are only for dictionaries in the configuration of a server, which there are none of. */
function refuseProgram(name: string): (args: SourceArguments) => never {
	return ({ structure }) => {
		refuseExpressions(structure, name);
		const what = `Dictionaries with ${name.replace("_", " ")} dictionary source`;
		throw new DbError("DICTIONARY_ACCESS_DENIED", `${what} are not allowed to be created from DDL query`);
	};
}

registerSource("file", (args) => new FileSource(args));
registerSource("http", (args) => new HttpSource(args));
registerSource("executable", refuseProgram("executable"));
registerSource("executable_pool", refuseProgram("executable_pool"));
