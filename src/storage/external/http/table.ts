import { bytesToString, decodeUtf8, encodeUtf8 } from "../../../common/bstr.ts";
import { type CompressionMethod, chooseCompressionMethod } from "../../../common/compression/index.ts";
import { DbError, SystemError } from "../../../common/errors.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { type HttpHeaders, urlParts, type WebAccess } from "../../http.ts";
import type { Sink } from "../../table.ts";
import { type ExternalSettings, headerSettings } from "../settings.ts";
import { ExternalStream, type ExternalStreamArguments, registerExternalStreamType } from "../stream.ts";
import { type Batching, HttpSink } from "./sink.ts";

const invalid = (message: string): DbError => new DbError("INVALID_SETTING_VALUE", message);

const certificates = /-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----/gs;

/** Batches as the settings of the query say that makes the stream, where Proton takes the number of rows for that of bytes. */
function batchingOf({ settings }: QueryContext): Batching {
	const wait = settings.number("insert_block_timeout_ms");
	return {
		rows: settings.number("max_insert_block_bytes"),
		bytes: settings.number("max_insert_block_size"),
		wait: wait < 0 ? Number.POSITIVE_INFINITY : wait,
	};
}

/** The same with what another query changes. */
function changedBatching(batching: Batching, context: QueryContext): Batching {
	const { settings } = context;
	const { rows, bytes, wait } = batchingOf(context);
	return {
		rows: settings.isChanged("max_insert_block_size") ? bytes : batching.rows,
		bytes: settings.isChanged("max_insert_block_bytes") ? rows : batching.bytes,
		wait: settings.isChanged("insert_block_timeout_ms") ? wait : batching.wait,
	};
}

/** A place that takes rows as the bodies of requests. */
class HttpStream extends ExternalStream {
	readonly kind = "HTTPExternalStream";
	readonly #url: string;
	readonly #headers: HttpHeaders;
	readonly #compression: CompressionMethod;
	readonly #batching: Batching;

	constructor(given: ExternalStreamArguments) {
		super(given);
		const { settings } = this;
		const url = settings.string("write_url") || settings.string("url");
		if (/[^\x21-\x7e]/.test(url)) throw new SystemError(0, "Bad URI syntax: URI contains invalid characters");
		this.#url = urlParts(url).path === "" ? `${url}/` : url;
		this.#compression = chooseCompressionMethod("", settings.string("compression_method"));
		this.#batching = batchingOf(given.context);
		this.#headers = this.#headersOf(urlParts(url).user);
	}

	#headersOf(userOfUrl: string | undefined): HttpHeaders {
		const { settings } = this;
		const login = (text: string): [string, string] => ["Authorization", `Basic ${btoa(text)}`];
		const user = settings.string("username");
		return [
			...headerSettings(this.metadata.settings).map(([name, value]): [string, string] => [name.replaceAll("_", "-"), value]),
			...(user ? [login(`${user}:${settings.string("password")}`)] : []),
			...(userOfUrl ? [login(encodeUtf8(userOfUrl))] : []),
		];
	}

	override validate(): void {
		this.checkSettings(this.settings);
		for (const { name, value } of this.metadata.settings) {
			if (name.startsWith("http_header_") && value.type !== "string") {
				throw invalid(`The value of ${name} must be a string, but got ${value.type}`);
			}
		}
	}

	override checkSettings(settings: ExternalSettings): void {
		if (!settings.string("write_url") && !settings.string("url")) throw invalid("Settings `url` and `write_url` cannot be both empty");
		if (settings.string("username") && this.metadata.settings.some(({ name }) => name === "http_header_Authorization")) {
			throw invalid("Settings conflict: username and http_header_Authorization are both set");
		}
	}

	override read(): PlanStep {
		throw new DbError("NOT_IMPLEMENTED", "Reading from HTTP external stream is not implemented yet");
	}

	/** Servers with certificates of their own need more than the usual `fetch`. */
	#webFor({ engine: { web, host } }: QueryContext): WebAccess | undefined {
		const { settings } = this;
		const [pem, file, key] = ["ssl_ca_pem", "ssl_ca_cert_file", "client_key"].map((name) => settings.string(name)) as [
			string,
			string,
			string,
		];
		const skips = settings.bool("skip_ssl_cert_check");
		if (!web || !host || !(pem || file || key || skips)) return web;
		const read = (path: string): string => {
			if (host.files.exists(path)) return bytesToString(host.files.read(path));
			const reason = "error:80000002:system library::No such file or directory";
			throw new SystemError(0, `SSL context exception: Error loading certificate from file ${decodeUtf8(file)}: ${reason}`);
		};
		const tls = {
			ca: pem || (file && read(host.fullPath(file))) || undefined,
			key: key || undefined,
			certificate: key.match(certificates)?.join("\n"),
			verifies: !skips,
		};
		return { ...web, fetch: host.fetchWith(tls) };
	}

	override write(context: QueryContext): Sink {
		const { settings } = context;
		return new HttpSink({
			header: this.metadata.columns.physical.map(({ name, type }) => ({ name, type })),
			web: this.#webFor(context),
			url: this.#url,
			method: this.settings.string("write_method").toUpperCase() || "POST",
			headers: this.#headers,
			format: this.dataFormat,
			settings: this.formatSettings(context),
			compression: this.#compression,
			compressionOptions: {
				level: settings.number("output_format_compression_level"),
				windowLog: settings.number("output_format_compression_zstd_window_log"),
			},
			isChunked: this.settings.bool("use_chunked_encoding"),
			batching: changedBatching(this.#batching, context),
			connectTimeout: settings.number("http_connection_timeout"),
			timeout: settings.number("http_receive_timeout"),
		});
	}
}

registerExternalStreamType("http", { create: (given) => new HttpStream(given) });
