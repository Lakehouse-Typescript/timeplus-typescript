import type { NameAndType } from "../../../common/block.ts";
import type { ErrorCodeName } from "../../../common/error-codes.ts";
import { DbError } from "../../../common/errors.ts";
import type { TlsOptions } from "../../../connectors/host.ts";
import { PulsarClient } from "../../../connectors/pulsar/client.ts";
import { PulsarError } from "../../../connectors/pulsar/errors.ts";
import { earliest, latest } from "../../../connectors/pulsar/messages.ts";
import { partitionSuffix, topicName } from "../../../connectors/pulsar/names.ts";
import { libraryError } from "../../../formats/arrow/errors.ts";
import { prepareOutput } from "../../../formats/index.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { parseSeekTo } from "../../../interpreter/rewrite/seek.ts";
import { columnsOf } from "../../../interpreter/table-reading.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { parseShards } from "../../stream/prune.ts";
import { pointsOfShards } from "../../stream/read.ts";
import type { ReadRequest, Sink } from "../../table.ts";
import { checkHeadersType, messageColumns, messageHeaders, messageKey, messageTime } from "../facts.ts";
import { inferMessageColumns } from "../infer.ts";
import type { ExternalSettings } from "../settings.ts";
import { ExternalStream, type ExternalStreamArguments, registerExternalStreamType } from "../stream.ts";
import { pulsarFacts } from "./facts.ts";
import { ReadFromPulsarStep } from "./read.ts";
import { PulsarSink } from "./sink.ts";
import type { Bookmark } from "./source.ts";

const EARLIEST = -2;
const LATEST = -1;

const invalid = (message: string): never => {
	throw new DbError("INVALID_SETTING_VALUE", message);
};

function checkSettings(settings: ExternalSettings): void {
	const has = (name: string): boolean => settings.string(name) !== "";
	for (const name of ["service_url", "topic"]) if (!has(name)) invalid(`${name} cannot be empty`);
	if (has("client_cert") !== has("client_key")) invalid("client_cert and client_key must be used together");
	if (has("client_cert") && has("jwt")) invalid("client_cert and client_key cannot be used with jwt at the same time");
}

/** Only the address decides whether a connection is encrypted; certificates do not matter without that. */
function tlsOf(settings: ExternalSettings): TlsOptions | undefined {
	if (!/^(pulsar\+ssl|https):/.test(settings.string("service_url"))) return undefined;
	const text = (name: string): string | undefined => settings.string(name) || undefined;
	const ca = text("ca_cert");
	return {
		ca,
		certificate: text("client_cert"),
		key: text("client_key"),
		// Who gives a certificate wants it to be used.
		verifies: ca !== undefined || !settings.bool("skip_server_cert_check"),
		checksName: settings.bool("validate_hostname"),
	};
}

/** A topic of Pulsar. */
class PulsarStream extends ExternalStream {
	readonly kind = "PulsarExternalStream";
	readonly #context: QueryContext;
	readonly #client: PulsarClient;
	/** For views, by the id of their query. */
	readonly #bookmarks = new Map<string, Map<string, readonly Bookmark[]>>();

	constructor(given: ExternalStreamArguments) {
		super(given);
		this.#context = given.context;
		this.#client = this.#newClient(this.settings);
	}

	#newClient(settings: ExternalSettings): PulsarClient {
		const { host } = this.#context.engine;
		if (!host) throw new DbError("NOT_IMPLEMENTED", "There is no network to reach Pulsar with");
		try {
			return new PulsarClient({
				host,
				url: settings.string("service_url"),
				tls: tlsOf(settings),
				token: settings.string("jwt") || undefined,
				log: (level, message) => this.log(this.#context, level, message),
			});
		} catch (error) {
			throw libraryError("std::invalid_argument", (error as Error).message);
		}
	}

	override get virtuals(): readonly NameAndType[] {
		return pulsarFacts;
	}

	override get preferredColumn(): string {
		return "_tp_sn";
	}

	override get hasOneMessagePerRow(): boolean {
		return this.metadata.columns.has(messageKey) || super.hasOneMessagePerRow;
	}

	get #topic(): string {
		return this.settings.string("topic");
	}

	get #url(): string {
		return this.settings.string("service_url");
	}

	/** The names of partitions; an error begins with `what`. */
	async #partitions(client: PulsarClient, topic: string, code: ErrorCodeName, what: string): Promise<string[]> {
		try {
			return await client.partitionsOf(topic);
		} catch (error) {
			if (error instanceof PulsarError) throw new DbError(code, `${what}${error.result}`, { cause: error });
			throw error;
		}
	}

	override async checkSettings(settings: ExternalSettings): Promise<void> {
		checkSettings(settings);
		const client = this.#newClient(settings);
		const topic = settings.string("topic");
		const what = `Failed to get partitions of topic ${topic} on ${settings.string("service_url")}, error=`;
		try {
			await this.#partitions(client, topic, "INVALID_SETTING_VALUE", what);
		} finally {
			client.close();
		}
	}

	override async validate(): Promise<void> {
		const { columns } = this.metadata;
		await this.checkSettings(this.settings);
		if (columns.has(messageTime)) {
			throw new DbError(
				"ILLEGAL_COLUMN",
				`Column \`${messageTime}\` is a reserved virtual column for Pulsar external streams and cannot be defined as a physical column`,
			);
		}
		const key = columns.get(messageKey);
		if (key && key.type.id !== "string" && key.type.id !== "fixed_string") {
			throw new DbError("ILLEGAL_COLUMN", `\`${messageKey}\` column must have type of string or fixed_string`);
		}
		const headers = columns.get(messageHeaders);
		if (headers) checkHeadersType(headers.type);
	}

	/** The partitions that the setting `shards` asks for. */
	async #chosen(context: QueryContext): Promise<string[]> {
		const topic = this.#topic;
		const what = `Failed to get partitions of topic ${topic} on ${this.#url}: `;
		const all = await this.#partitions(this.#client, topic, "CANNOT_CONNECT_SERVER", what);
		const setting = context.settings.string("shards");
		if (setting === "") return all;
		return parseShards(setting).map((shard) => {
			const found = all.find((name) => name.endsWith(`${partitionSuffix}${shard}`));
			return found ?? invalid(`Invalid shard ${shard}, available partitions: ${all.join(", ")}`);
		});
	}

	override async read(request: ReadRequest): Promise<PlanStep> {
		const { context, streaming } = request;
		const topics = await this.#chosen(context);
		const header = columnsOf(this, request.columns.length > 0 ? request.columns : [this.preferredColumn]);
		const given = streaming ? streaming.seekTo : parseSeekTo(context.settings.string("seek_to") || "earliest", Date.now());
		const starts = pointsOfShards(given, topics.length).map(({ by, point }) => {
			const number = Number(point);
			if (by === "time") return number;
			if (number !== EARLIEST && number !== LATEST) return invalid("Number based seek_to is not supported in Pulsar external stream");
			return number === EARLIEST ? earliest : latest;
		});
		if (context.settings.number("record_consume_timeout_ms") <= 0) invalid("record_consume_timeout_ms must be greater than 0");
		return new ReadFromPulsarStep({
			client: this.#client,
			url: this.#url,
			parts: topics.map((topic, i) => ({ topic, start: starts[i]! })),
			name: `tp-${this.id.name}-${context.queryId}`,
			streaming: streaming !== undefined,
			columns: messageColumns(header, this.metadata.columns, pulsarFacts),
			format: this.dataFormat,
			settings: this.formatSettings(context),
			traffic: this.traffic,
			bookmarks: this.#bookmarksFor(context),
			log: (level, message) => this.log(context, level, message),
		});
	}

	#bookmarksFor(context: QueryContext): Map<string, readonly Bookmark[]> {
		if (context.session.client.interface !== "background") return new Map();
		const known = this.#bookmarks.get(context.queryId) ?? new Map<string, readonly Bookmark[]>();
		this.#bookmarks.set(context.queryId, known);
		return known;
	}

	override async write(context: QueryContext): Promise<Sink> {
		const settings = this.formatSettings(context);
		await prepareOutput(this.dataFormat, settings);
		const number = (name: string): number => context.settings.number(name);
		const topic = this.#topic;
		try {
			const producer = await this.#client.producer({
				topic: topicName(topic),
				name: `tp-${this.id.name}-${context.queryId}-1`,
				batch: {
					messages: number("output_batch_max_messages"),
					bytes: number("output_batch_max_size_bytes"),
					delay: number("output_batch_max_delay_ms"),
				},
				mostPending: number("pulsar_max_pending_messages"),
			});
			return new PulsarSink({
				header: this.metadata.columns.physical.map(({ name, type }) => ({ name, type })),
				producer,
				format: this.dataFormat,
				settings,
				context,
				oneMessagePerRow: this.hasOneMessagePerRow,
				traffic: this.traffic,
				log: (level, message) => this.log(context, level, message),
			});
		} catch (error) {
			if (!(error instanceof PulsarError)) throw error;
			throw new DbError("CANNOT_CONNECT_SERVER", `Failed to create producer for topic ${topic} on ${this.#url}: ${error.result}`, {
				cause: error,
			});
		}
	}

	override shutdown(): void {
		this.#client.close();
	}
}

registerExternalStreamType("pulsar", { inferColumns: inferMessageColumns, create: (given) => new PulsarStream(given) });
