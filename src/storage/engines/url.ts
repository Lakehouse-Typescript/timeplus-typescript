import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { type CompressionMethod, chooseCompressionMethod, contentEncodingOf } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import { contentTypeOf, findFormat, requireFormatOfFile } from "../../formats/registry.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { evaluateOrName } from "../../interpreter/evaluate.ts";
import type { AlterCommand, Expression } from "../../parser/ast.ts";
import { formatLiteral } from "../../parser/index.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { formatSettingsFrom } from "../../serialization/index.ts";
import type { ColumnsDescription } from "../columns.ts";
import { type DataPlace, FormatReading, FormatSink, inferColumns } from "../formatted-rows.ts";
import { expandAddresses } from "../globs.ts";
import { checkUrl, Download, firstAvailable, type HttpHeaders, Upload, urlParts } from "../http.ts";
import { collectionName, type NamedCollection } from "../named-collections.ts";
import { checkPartitionName, PartitionedSink } from "../partitioned-sink.ts";
import { readWithSources } from "../rows-table.ts";
import { type ReadRequest, type Sink, Table, type TableFeatures, type TableId, type TableMetadata } from "../table.ts";
import { PARTITION_PLACE } from "../user-files.ts";
import { type DataFormat, tableFormatSettings, textArgument } from "./file.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { registerTableEngine } from "./registry.ts";

/** Rows that another server has, in any format. */

export interface UrlSource {
	/** May have patterns: `,` between servers, `|` between copies of the same. */
	readonly url: string;
	readonly headers: HttpHeaders;
	/** The one for new rows; `POST` if it is empty. */
	readonly method: string;
}

const usage =
	"Storage URL requires 1-4 arguments: url, name of used format (taken from file extension by default), optional compression method, optional headers (specified as `headers('name'='value', 'name2'='value2')`)";

const hasPatterns = (url: string): boolean => (url.includes("{") && url.includes("}")) || url.includes("|");

/** Each entry has the addresses of one server or file. */
function addresses(url: string, context: QueryContext): string[][] {
	if (!hasPatterns(url)) return [[url]];
	const most = context.settings.number("glob_expansion_max_elements");
	return expandAddresses(url, ",", most).map((one) => expandAddresses(one, "|", most));
}

function compressionOf({ url }: UrlSource, format: DataFormat): CompressionMethod {
	return chooseCompressionMethod(urlParts(url).path, format.compression);
}

/** Finds out the columns from what the other server sends. */
async function columnsOfUrl(source: UrlSource, format: DataFormat, context: QueryContext): Promise<ColumnsDescription> {
	const { url, headers } = source;
	const { settings, engine } = context;
	const urls = addresses(url, context).flat();
	const options = { web: engine.web, headers, settings };
	const compression = compressionOf(source, format);
	const places = urls.map((_, i): DataPlace => {
		return {
			path: "",
			compression,
			// If one cannot be reached, those after it take its place.
			open: async () => {
				const download = await firstAvailable(urls.slice(i), options);
				return download.isEmpty && settings.bool("engine_url_skip_empty_files") ? undefined : download;
			},
		};
	});
	return inferColumns(format.name, places, format.settings ?? formatSettingsFrom(settings), context);
}

/** Reads from another server with `GET`, and sends new rows to it with `POST`. */
export class UrlTable extends Table {
	readonly engine = "URL";
	readonly #source: UrlSource;
	readonly #format: DataFormat;

	private constructor(id: TableId, metadata: TableMetadata, source: UrlSource, format: DataFormat) {
		super(id, metadata);
		this.#source = source;
		this.#format = format;
	}

	static async open(id: TableId, metadata: TableMetadata, source: UrlSource, format: DataFormat, context: QueryContext): Promise<UrlTable> {
		compressionOf(source, format);
		findFormat(format.name);
		let { columns } = metadata;
		if (columns.size === 0) columns = await columnsOfUrl(source, format, context);
		else if (columns.all.some(({ defaultKind }) => defaultKind !== undefined && defaultKind !== "default")) {
			throw new DbError("BAD_ARGUMENTS", "Table engine URL doesn't support special columns like MATERIALIZED, ALIAS or EPHEMERAL");
		}
		checkUrl(context.engine.web, source.url);
		return new UrlTable(id, { ...metadata, columns }, source, format);
	}

	override get features(): TableFeatures {
		return { subcolumns: true, insertPartitions: true, insertBlocks: this.#format.name === "ORC" ? "large" : "small" };
	}

	override read(request: ReadRequest): PlanStep {
		const { context } = request;
		const { settings, engine } = context;
		const { url, headers } = this.#source;
		const reading = new FormatReading(this, request, this.#format.name, this.#format.settings);
		const compression = compressionOf(this.#source, this.#format);
		const servers = addresses(url, context);
		const skipsMissing = hasPatterns(url) && settings.bool("http_skip_not_found_url_for_globs");
		const options = { web: engine.web, headers, settings, skipsMissing };
		const places = servers.map(
			(urls): DataPlace => ({
				path: encodeUtf8(urls[0]!),
				compression,
				open: () => (urls.length === 1 ? new Download(urls[0]!, options) : firstAvailable(urls, options)),
			}),
		);
		return readWithSources(this, request, reading.header, () => reading.source(places), {
			processor: this.engine,
			streams: servers.length,
		});
	}

	override async write(
		context: QueryContext,
		_columns?: readonly string[],
		options: { partitionBy?: Expression | undefined } = {},
	): Promise<Sink> {
		const { url } = this.#source;
		const header = this.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
		const settings = this.#format.settings ?? formatSettingsFrom(context.settings);
		const compression = compressionOf(this.#source, this.#format);
		const open = (to: string): Sink => {
			const upload = new Upload(to, {
				web: context.engine.web,
				method: this.#source.method || "POST",
				contentType: contentTypeOf(this.#format.name, header, settings),
				contentEncoding: contentEncodingOf(compression),
			});
			return new FormatSink(header, this.#format.name, settings, upload, { compression, level: 3 });
		};
		if (!options.partitionBy || !url.includes(PARTITION_PLACE)) return open(url);
		return PartitionedSink.open(header, options.partitionBy, context, (partition) => {
			checkPartitionName(partition, true);
			return open(url.replaceAll(PARTITION_PLACE, decodeUtf8(partition)));
		});
	}

	override async checkAlter(commands: readonly AlterCommand[]): Promise<void> {
		this.allowOnly(commands, ({ kind }) => kind === "modify_comment");
	}
}

/** Takes `headers('name' = 'value', …)` out of some arguments, and puts the values of the others in their places. */
export async function takeHeaders(args: Expression[], context: QueryContext): Promise<HttpHeaders> {
	let headers: [string, string][] | undefined;
	const incorrect = (problem: string): DbError => new DbError("BAD_ARGUMENTS", problem);
	const text = async (node: Expression, what: string): Promise<string> => {
		const value = await evaluateOrName(node, context);
		if (value.type === "string") return value.value;
		throw incorrect(`Expected string as header ${what}`);
	};
	for (const [i, node] of args.entries()) {
		if (node.kind !== "function") args[i] = { kind: "literal", value: await evaluateOrName(node, context) };
		else if (node.name === "headers") {
			if (headers) throw incorrect(`URL table function can have only one key-value argument: headers=(). ${usage}`);
			headers = [];
			for (const header of node.args) {
				if (header.kind !== "function" || header.name !== "equals") throw incorrect(`Headers argument is incorrect. ${usage}`);
				headers.push([await text(header.args[0]!, "name"), await text(header.args[1]!, "value")]);
			}
		} else if (node.name !== "equals") args[i] = { kind: "literal", value: await evaluateOrName(node, context) };
	}
	const place = args.findIndex((node) => node.kind === "function" && node.name === "headers");
	if (place >= 0) args.splice(place, 1);
	return headers ?? [];
}

export interface UrlConfiguration extends UrlSource {
	readonly format: string;
	readonly compression: string;
	readonly structure: string;
}

const requiredKeys = ["url"];
const optionalKeys = [
	"http_method",
	"headers.header.name",
	"method",
	"compression_method",
	"filename",
	"structure",
	"compression",
	"headers.header.value",
	"description",
	"format",
];
const headerKey = /headers.header\[[0-9]*\].(name|value)/;

function headersOf(collection: NamedCollection): HttpHeaders {
	const headers: [string, string][] = [];
	for (const [key, { value }] of collection.entries) {
		const end = /^(headers\..*)\.name$/.exec(key);
		if (end) headers.push([value, collection.get(`${end[1]}.value`) ?? ""]);
	}
	return headers;
}

/** Reads the arguments from a named collection, if the first of them is one. */
export async function urlFromCollection(args: readonly Expression[], context: QueryContext): Promise<UrlConfiguration | undefined> {
	const name = collectionName(args);
	if (name === undefined) return undefined;
	const { settings, engine } = context;
	let collection = engine.namedCollections.get(name);
	const values: [string, string][] = [];
	const others: Expression[] = [];
	for (const node of args.slice(1)) {
		if (node.kind === "function" && node.name === "equals" && node.args.length === 2) {
			const [key, value] = [await evaluateOrName(node.args[0]!, context), await evaluateOrName(node.args[1]!, context)];
			if (key.type !== "string") throw new DbError("BAD_ARGUMENTS", `Argument 'key' must be a literal with type string, got ${key.type}`);
			values.push([key.value, value.type === "string" ? value.value : formatLiteral(value)]);
		} else if (node.kind !== "function") throw new DbError("BAD_ARGUMENTS", "Expected key-value argument or function");
		else if (settings.bool("allow_named_collection_override_by_default")) others.push(node);
		else {
			throw new DbError("BAD_ARGUMENTS", "Override not allowed because setting allow_override_by_default is disabled");
		}
	}
	collection = collection.withValues(values, settings);
	const keys = `equired keys: ${requiredKeys.join(", ")}, optional keys: ${optionalKeys.join(", ")}`;
	for (const key of collection.entries.keys()) {
		if (requiredKeys.includes(key) || optionalKeys.includes(key) || headerKey.test(key)) continue;
		throw new DbError("BAD_ARGUMENTS", `Unexpected key ${key} in named collection. R${keys}`);
	}
	const url = collection.get("url");
	if (url === undefined) throw new DbError("BAD_ARGUMENTS", `Required keys (url) are not specified. All r${keys}`);
	const method = collection.get("http_method") ?? collection.get("method") ?? "";
	if (method !== "" && method !== "POST" && method !== "PUT") {
		throw new DbError("BAD_ARGUMENTS", `HTTP method can be POST or PUT (current: ${method}). For insert default is POST, for select GET`);
	}
	const format = collection.get("format") ?? "auto";
	return {
		url: decodeUtf8(url),
		headers: [...headersOf(collection), ...(await takeHeaders(others, context))],
		method,
		format: format === "auto" ? formatOfUrl(url) : format,
		compression: collection.get("compression_method") ?? collection.get("compression") ?? "auto",
		structure: collection.get("structure") ?? "auto",
	};
}

const formatOfUrl = (url: string): string => requireFormatOfFile(encodeUtf8(urlParts(decodeUtf8(url)).path));

registerTableEngine("URL", {
	features: { settings: true, schemaInference: true },
	async create(given) {
		const { args, id, storage, context } = given;
		let configuration = await urlFromCollection(args, context);
		if (!configuration) {
			if (args.length === 0 || args.length > 3) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", usage);
			// The headers stay in the definition, or they would be lost after a restart.
			const own = [...args];
			const headers = await takeHeaders(own, context);
			const url = await textArgument(own, 0, "url", context);
			const format = own.length > 1 ? await textArgument(own, 1, "format", context) : "auto";
			const compression = own.length > 2 ? await textArgument(own, 2, "compression_method", context) : "auto";
			let next = 0;
			for (const [i, node] of args.entries()) if (!(node.kind === "function" && node.name === "headers")) args[i] = own[next++]!;
			configuration = {
				url: decodeUtf8(url),
				headers,
				method: "",
				format: format === "auto" ? formatOfUrl(url) : format,
				compression,
				structure: "auto",
			};
		}
		if (configuration.headers.some(([name]) => name === "Range")) throw new DbError("BAD_ARGUMENTS", "Range headers are not allowed");
		const { format, compression } = configuration;
		const settings = tableFormatSettings(storage?.settings, context);
		return UrlTable.open(id, plainMetadata(given), configuration, { name: format, settings, compression }, context);
	},
});
