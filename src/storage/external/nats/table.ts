import type { NameAndType } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import { randomUuid } from "../../../common/uuid.ts";
import type { TlsOptions } from "../../../connectors/host.ts";
import { NatsConnection } from "../../../connectors/nats/connection.ts";
import { readCredentials } from "../../../connectors/nats/credentials.ts";
import { NatsError } from "../../../connectors/nats/errors.ts";
import { type AckPolicy, type ConsumerConfig, type DeliverPolicy, JetStream } from "../../../connectors/nats/jetstream.ts";
import { prepareOutput } from "../../../formats/index.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { columnsOf } from "../../../interpreter/table-reading.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { type DataType, isNullable, types } from "../../../types/index.ts";
import { readFromStorage } from "../../rows-table.ts";
import type { ReadRequest, Sink } from "../../table.ts";
import {
	checkHeadersType,
	checkOneMessagePerRow,
	hasMessageFacts,
	messageColumns,
	messageFacts,
	messageHeaders,
	messageKey,
	messageTime,
	timeType,
} from "../facts.ts";
import { inferMessageColumns } from "../infer.ts";
import type { ExternalSettings } from "../settings.ts";
import { ExternalStream, type ExternalStreamArguments, registerExternalStreamType } from "../stream.ts";
import { NatsSink } from "./sink.ts";
import { NatsSource } from "./source.ts";

const virtuals: readonly NameAndType[] = [
	...messageFacts,
	{ name: "_nats_subject", type: types.string },
	{ name: "_nats_timestamp", type: timeType },
];

const invalid = (message: string): never => {
	throw new DbError("INVALID_SETTING_VALUE", `NATS JetStream: ${message}`);
};

const deliverPolicies: ReadonlySet<string> = new Set(["all", "last", "new", "by_start_sequence", "by_start_time"]);

function checkSettings(settings: ExternalSettings): void {
	const has = (name: string): boolean => settings.string(name) !== "";
	for (const name of ["url", "subject", "stream_name"]) if (!has(name)) invalid(`'${name}' cannot be empty`);
	const ack = settings.string("ack_policy");
	if (!["none", "all", "explicit"].includes(ack)) invalid(`'ack_policy' must be 'none', 'all', or 'explicit', got '${ack}'`);
	const deliver = settings.string("deliver_policy");
	if (!deliverPolicies.has(deliver)) {
		invalid(`'deliver_policy' must be 'all', 'last', 'new', 'by_start_sequence', or 'by_start_time', got '${deliver}'`);
	}
	const logins = [has("nats_username") && has("nats_password"), has("nats_token"), has("nats_creds_file"), has("nats_nkey_seed")];
	if (logins.filter(Boolean).length > 1) {
		invalid("only one authentication method can be used at a time (username/password, token, credentials file, or NKey)");
	}
	if (has("nats_cert_file") !== has("nats_key_file")) invalid("'nats_cert_file' and 'nats_key_file' must be used together for mTLS");
}

function checkKeyType(type: DataType): void {
	const plain = isNullable(type) ? type.nested : type;
	if (plain.id === "string" || plain.id === "fixed_string") return;
	throw new DbError(
		"ILLEGAL_COLUMN",
		`\`${messageKey}\` column for NATS JetStream only supports String type (NATS subjects are strings), got ${plain.name}`,
	);
}

/** A subject of a stream of NATS. */
class NatsStream extends ExternalStream {
	readonly kind = "NATSJetstreamExternalStream";
	readonly #context: QueryContext;
	/** The connection for all queries. */
	#jetStream: Promise<JetStream> | undefined;
	#isStopped = false;

	constructor(given: ExternalStreamArguments) {
		super(given);
		this.#context = given.context;
		// ALTER may have set anything, which queries will complain about.
		if (!given.attach) checkSettings(this.settings);
		this.#checkColumns(given.attach);
	}

	override get virtuals(): readonly NameAndType[] {
		return virtuals;
	}

	override get preferredColumn(): string {
		return "_tp_sn";
	}

	override get hasOneMessagePerRow(): boolean {
		return hasMessageFacts(this.metadata.columns) || super.hasOneMessagePerRow;
	}

	get #subject(): string {
		return this.settings.string("subject");
	}

	get #stream(): string {
		return this.settings.string("stream_name");
	}

	#checkColumns(isLoaded: boolean): void {
		const { settings } = this;
		const { columns } = this.metadata;
		if (columns.has(messageTime) && !isLoaded) {
			throw new DbError(
				"ILLEGAL_COLUMN",
				`Column \`${messageTime}\` is a reserved virtual column for NATS JetStream external streams and cannot be defined as a physical column`,
			);
		}
		const key = columns.get(messageKey);
		if (key) checkKeyType(key.type);
		const headers = columns.get(messageHeaders);
		if (headers) checkHeadersType(headers.type);
		const setting = "one_message_per_row";
		checkOneMessagePerRow(columns, settings.isChanged(setting) ? settings.bool(setting) : undefined);
		const consumer = settings.string("consumer_name");
		if (/[. ]/.test(consumer)) {
			invalid(`'consumer_name' must not contain '.' or spaces (dots are the NATS subject token delimiter), got '${consumer}'`);
		}
	}

	override async validate(): Promise<void> {
		const jetStream = await this.#connect();
		try {
			await jetStream.stream(this.#stream);
		} catch (error) {
			this.shutdown();
			if (!(error instanceof NatsError)) throw error;
			throw new DbError(
				"CANNOT_CONNECT_SERVER",
				`Failed to get JetStream stream info for '${this.#stream}' on ${this.settings.string("url")}: ${error.problem} (ensure the stream exists)`,
			);
		}
	}

	/** The text of a file; or the setting itself, if it is a certificate or a key. */
	#fileOf(name: string): string | undefined {
		const text = this.settings.string(name);
		if (text === "" || text.includes("-----BEGIN")) return text || undefined;
		const { host } = this.#context.engine;
		const path = host!.fullPath(text);
		if (!host!.files.exists(path)) throw new NatsError(name === "nats_creds_file" ? "Error" : "SSL Error", `There is no file ${text}`);
		return new TextDecoder().decode(host!.files.read(path));
	}

	get #tls(): TlsOptions | undefined {
		if (!this.settings.bool("nats_tls") && !/^(nats\+)?tls:\/\//.test(this.settings.string("url"))) return undefined;
		return {
			ca: this.#fileOf("nats_ca_file"),
			certificate: this.#fileOf("nats_cert_file"),
			key: this.#fileOf("nats_key_file"),
			verifies: true,
		};
	}

	async #open(): Promise<JetStream> {
		const { settings } = this;
		const { host } = this.#context.engine;
		if (!host) throw new DbError("NOT_IMPLEMENTED", "There is no network to reach NATS with");
		const setting = (name: string): string | undefined => settings.string(name) || undefined;
		const url = settings.string("url");
		try {
			const file = this.#fileOf("nats_creds_file");
			const [user, password] = [setting("nats_username"), setting("nats_password")];
			const connection = await NatsConnection.open({
				host,
				url,
				tls: this.#tls,
				...(user && password && { user, password }),
				token: setting("nats_token"),
				...(file ? readCredentials(file) : { seed: setting("nats_nkey_seed") }),
				mostReconnects: settings.number("max_reconnects"),
				reconnectWait: settings.number("reconnect_wait_ms"),
				isStopped: () => this.#isStopped,
				log: (level, message) => this.log(this.#context, level, message),
			});
			return new JetStream(connection);
		} catch (error) {
			if (!(error instanceof NatsError)) throw error;
			throw new DbError("CANNOT_CONNECT_SERVER", `Failed to connect to NATS server at ${url}: ${error.problem}`);
		}
	}

	/** The connection that is there, or a new one if it is gone. */
	async #connect(): Promise<JetStream> {
		if (this.#isStopped) throw new DbError("ABORTED", "NATS JetStream external stream is shutting down");
		const known = this.#jetStream;
		if (known) {
			const jetStream = await known;
			if (!jetStream.connection.isClosed) return jetStream;
			if (this.#jetStream === known) this.#jetStream = undefined;
			return this.#connect();
		}
		const opened = this.#open();
		this.#jetStream = opened;
		opened.catch(() => {
			if (this.#jetStream === opened) this.#jetStream = undefined;
		});
		return opened;
	}

	#consumerFor(context: QueryContext): ConsumerConfig {
		const { settings } = this;
		const policy = settings.string("deliver_policy") as DeliverPolicy;
		const given = settings.string("consumer_name");
		// A view that starts again would find the consumer of its last try.
		const name = given || `proton-${context.queryId}-${randomUuid().slice(0, 8)}`.replace(/[. ]/g, "-");
		return {
			name,
			...(settings.bool("durable") && { durable_name: name }),
			deliver_policy: policy,
			...(policy === "by_start_sequence" && { opt_start_seq: settings.number("start_sequence") }),
			...(policy === "by_start_time" && startTime(settings.string("start_time"))),
			ack_policy: settings.string("ack_policy") as AckPolicy,
			filter_subject: this.#subject,
			max_ack_pending: settings.number("max_ack_pending"),
		};
	}

	override async read(request: ReadRequest): Promise<PlanStep> {
		const { context, streaming } = request;
		const { settings } = this;
		const header = columnsOf(this, request.columns.length > 0 ? request.columns : [this.preferredColumn]);
		const options = {
			jetStream: () => this.#connect(),
			stream: this.#stream,
			consumer: this.#consumerFor(context),
			isShared: settings.string("consumer_name") !== "",
			batch: Math.max(1, settings.number("batch_size")),
			patience: Math.max(100, settings.number("fetch_timeout_ms")),
			stallTimeout: settings.number("nats_stall_timeout_ms"),
			isFinite: streaming === undefined,
			columns: messageColumns(header, this.metadata.columns, virtuals),
			format: this.dataFormat,
			settings: this.formatSettings(context),
			traffic: this.traffic,
		};
		await this.#connect();
		return readFromStorage(
			this.kind,
			header,
			(own) => new NatsSource({ ...options, context: own, log: (level, message) => this.log(own, level, message) }),
			{
				processor: "NATSJetstreamSource",
				processorDescription: `subject=${this.#subject} stream=${this.#stream}`,
				streaming: streaming !== undefined,
			},
		);
	}

	override async write(context: QueryContext): Promise<Sink> {
		const settings = this.formatSettings(context);
		await prepareOutput(this.dataFormat, settings);
		return new NatsSink({
			header: this.metadata.columns.physical.map(({ name, type }) => ({ name, type })),
			jetStream: await this.#connect(),
			subject: this.#subject,
			format: this.dataFormat,
			settings,
			context,
			oneMessagePerRow: this.hasOneMessagePerRow,
			traffic: this.traffic,
			log: (level, message) => this.log(context, level, message),
		});
	}

	override shutdown(): void {
		this.#isStopped = true;
		// What is on its way may arrive.
		this.#jetStream?.then(
			({ connection }) => connection.drain(),
			() => {},
		);
		this.#jetStream = undefined;
	}
}

/** The number at the start of a text, in nanoseconds since 1970. */
function startTime(text: string): Pick<ConsumerConfig, "opt_start_time"> {
	if (text === "") return {};
	const number = /^\s*([+-]?\d+)/.exec(text)?.[1];
	const time = number === undefined ? undefined : BigInt(number.replace("+", ""));
	if (time === undefined || BigInt.asIntN(64, time) !== time) {
		return invalid(`'start_time' must be a Unix timestamp in nanoseconds, got '${text}'`);
	}
	return time === 0n ? {} : { opt_start_time: time };
}

registerExternalStreamType("nats_jetstream", { inferColumns: inferMessageColumns, create: (given) => new NatsStream(given) });
