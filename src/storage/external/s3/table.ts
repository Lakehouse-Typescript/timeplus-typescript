import { decodeUtf8, encodeUtf8 } from "../../../common/bstr.ts";
import { chooseCompressionMethod } from "../../../common/compression/index.ts";
import { DbError } from "../../../common/errors.ts";
import { VERSION } from "../../../common/version.ts";
import { awsCredentials, googleAuthorization } from "../../../connectors/s3/credentials.ts";
import { parseS3Url } from "../../../connectors/s3/location.ts";
import { findFormat, formatOfFile } from "../../../formats/registry.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { changeFormatSettings, type FormatSettings } from "../../../serialization/index.ts";
import { parseType } from "../../../types/index.ts";
import { FormatReading, inferColumns } from "../../formatted-rows.ts";
import { checkUrl } from "../../http.ts";
import { checkPartitionName, PartitionedSink } from "../../partitioned-sink.ts";
import type { ReadRequest, Sink } from "../../table.ts";
import { PARTITION_PLACE } from "../../user-files.ts";
import type { ExternalSettings } from "../settings.ts";
import { ExternalTable, type ExternalTableArguments, registerExternalTableType } from "../table.ts";
import { ReadS3Step } from "./read.ts";
import { asking, type S3Access, s3Client, uploadOptions } from "./requests.ts";
import { S3Sink } from "./sink.ts";

/** Files in a bucket of S3, or of a service that speaks its protocol. */

const invalid = (message: string): DbError => new DbError("INVALID_SETTING_VALUE", message);

const virtuals = ["_path", "_file"].map((name) => ({ name, type: parseType("low_cardinality(string)") }));

/** The address of the bucket. */
function bucketUrl(settings: ExternalSettings): string {
	const [endpoint, bucket, region] = ["endpoint", "bucket", "region"].map((name) => settings.string(name)) as [string, string, string];
	if (endpoint !== "") return `${endpoint.endsWith("/") ? endpoint : `${endpoint}/`}${bucket && `${bucket}/`}`;
	if (bucket === "") throw invalid("bucket cannot be empty");
	if (region === "") throw invalid("region cannot be empty when endpoint is not provided");
	return `https://s3.${region}.amazonaws.com/${bucket}/`;
}

/** The names of the files tell the format if the settings do not. */
function formatOf(settings: ExternalSettings, readKey: string, writeKey: string): string {
	const given = settings.isChanged("data_format") ? settings.string("data_format") : "auto";
	if (given !== "auto") return given;
	const [read, written] = [readKey, writeKey].map((key) => formatOfFile(key) ?? "") as [string, string];
	if (!read && !written) throw invalid("Cannot detect data format from select_key () nor insert_key ()");
	if (read && written && read !== written) {
		throw invalid(`The data formats detected from select_key (${read}) and insert_key (${written}) do not match`);
	}
	const format = written || read;
	return format === "JSON" ? "JSONEachRow" : format;
}

/** Finds the files that were written with a key: `{_partition_id}.csv` gives `**.*.csv`. */
function readKeyFor(writeKey: string): string {
	const key = writeKey.replaceAll(PARTITION_PLACE, "**");
	const at = key.includes(".") ? key.indexOf(".") : key.length;
	return `${key.slice(0, at)}.*${key.slice(at)}`;
}

/** Checks a name that has the value of `PARTITION BY` in it. */
function checkName(name: string, what: string, allowsSlash: boolean): void {
	if (encodeUtf8(decodeUtf8(name)) !== name) throw new DbError("CANNOT_PARSE_TEXT", `Incorrect non-UTF8 sequence in ${what}`);
	checkPartitionName(name, allowsSlash);
}

class S3Table extends ExternalTable {
	readonly #url: string;
	readonly #access: S3Access;
	readonly #format: string;
	readonly #readKey: string;
	readonly #writeKey: string;

	constructor(given: ExternalTableArguments) {
		super(given);
		const { settings, context } = this;
		this.#url = bucketUrl(settings);
		const location = parseS3Url(this.#url);
		const [readKey, writeKey] = [settings.string("read_from"), settings.string("write_to")];
		if (!readKey && !writeKey) throw invalid("select_key and insert_key cannot be empty at the same time");
		this.#format = formatOf(settings, readKey, writeKey);
		this.#readKey = readKey || readKeyFor(writeKey);
		this.#writeKey = writeKey;
		const { fetch } = checkUrl(context.engine.web, this.#url);
		const { host } = context.engine;
		const [accessKey, secretKey] = [settings.string("access_key_id"), settings.string("secret_access_key")];
		const usesEnvironment = settings.bool("use_environment_credentials");
		const log = (message: string): void => this.log("warning", message);
		this.#access = {
			fetch,
			location,
			region: settings.string("region"),
			...(settings.string("http_client") === "gcp_oauth"
				? {
						authorization: googleAuthorization({
							fetch,
							account: settings.string("service_account"),
							service: settings.string("metadata_service"),
							path: settings.string("request_token_path"),
						}),
					}
				: { credentials: accessKey || secretKey ? { accessKey, secretKey } : awsCredentials({ fetch, host, usesEnvironment, log }) }),
		};
	}

	/** Looks whether the bucket is there, and whether the columns are known. */
	async checkPlace(): Promise<void> {
		const { location } = this.#access;
		const { bucket } = location;
		const client = s3Client(this.#access, this.context.settings);
		const isThere = await asking(
			location,
			() => client.hasBucket(),
			(reason, { status }) =>
				new DbError("AWS_ERROR", `Failed to call HeadBucket API, code=${status} error=${reason}: Could not validate bucket ${bucket}`),
		);
		if (!isThere) throw invalid(`Bucket ${bucket} does not exist`);
		if (this.metadata.columns.size > 0) return;
		const format = this.#format;
		if (findFormat(format).hasFixedColumns) {
			this.metadata = { ...this.metadata, columns: await inferColumns(format, [], this.#formatSettings(this.context), this.context) };
			return;
		}
		const inner = new DbError(
			"CANNOT_EXTRACT_STREAM_STRUCTURE",
			`Cannot extract stream structure from ${format} format file, because there are no files with provided path in S3. You must specify stream structure manually`,
		);
		throw new DbError(
			"CANNOT_EXTRACT_STREAM_STRUCTURE",
			`Cannot extract table structure from ${format} format file:\n${inner.display()} (version ${VERSION})\nYou can specify the structure manually`,
		);
	}

	override get sinkName(): string {
		return this.#isPartitioned && this.metadata.partitionKey ? "PartitionedSink" : "S3ExternalTableSink";
	}

	/** Each value of `PARTITION BY` can have files of its own. */
	get #isPartitioned(): boolean {
		return (this.#writeKey + this.#access.location.bucket).includes(PARTITION_PLACE);
	}

	override get virtuals(): typeof virtuals {
		return virtuals.filter(({ name }) => !this.metadata.columns.get(name));
	}

	#formatSettings(context: QueryContext): FormatSettings {
		return changeFormatSettings(this.settings.formatSettings(context), { protobuf: { allowsManyRows: true } });
	}

	override read(request: ReadRequest): PlanStep {
		const { context } = request;
		return new ReadS3Step({
			client: s3Client(this.#access, context.settings),
			location: this.#access.location,
			key: this.#readKey,
			compression: this.settings.string("compression_method"),
			rows: new FormatReading(this, request, this.#format, this.#formatSettings(context)),
			request,
			virtuals: this.virtuals,
		});
	}

	override async write(context: QueryContext): Promise<Sink> {
		if (!this.#writeKey) throw invalid("S3 external stream without the write_to setting is read-only.");
		const { settings } = context;
		const own = this.context.settings;
		const either = (name: string): number => (settings.isChanged(name) ? settings : own).number(name);
		const { bucket } = this.#access.location;
		const isForView = context.session.client.interface === "background";
		const header = this.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
		const given = {
			header,
			format: this.#format,
			settings: this.#formatSettings(context),
			compression: chooseCompressionMethod(this.#writeKey, this.settings.string("compression_method")),
			upload: uploadOptions(settings),
			enough: either("s3_min_upload_file_size"),
			patience: either("s3_max_upload_idle_seconds"),
			checks: either("s3_check_objects_after_upload") !== 0,
			log: (message: string) => this.log("error", message),
		};
		const open = (key: string, toBucket: string): S3Sink => {
			const location = { ...this.#access.location, bucket: toBucket };
			return new S3Sink({ ...given, client: s3Client({ ...this.#access, location }, settings, isForView), location, key });
		};
		const partitionBy = this.metadata.partitionKey?.definition;
		if (!partitionBy || !this.#isPartitioned) return open(this.#writeKey, bucket);
		return PartitionedSink.open(header, partitionBy, context, (partition) => {
			const toBucket = bucket.replaceAll(PARTITION_PLACE, partition);
			checkName(toBucket, "bucket name", false);
			const key = this.#writeKey.replaceAll(PARTITION_PLACE, partition);
			if (key === "" || key.length > 1024) {
				throw new DbError("BAD_ARGUMENTS", `Incorrect key length (not empty, max 1023 characters), got: ${key.length}`);
			}
			checkName(key, "key", true);
			return open(key, toBucket);
		});
	}
}

registerExternalTableType("s3", {
	async create(given) {
		const table = new S3Table(given);
		if (!given.attach) await table.checkPlace();
		return table;
	},
});
