import type { NameAndType } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import type { Settings } from "../../../common/settings.ts";
import type { Host } from "../../../connectors/host.ts";
import { accessProblem } from "../../../connectors/kafka/broker.ts";
import { KafkaClient } from "../../../connectors/kafka/client.ts";
import type { KafkaConfig } from "../../../connectors/kafka/config.ts";
import type { KafkaConsumer } from "../../../connectors/kafka/consumer.ts";
import { errorText, type KafkaError } from "../../../connectors/kafka/errors.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { columnsOf } from "../../../interpreter/table-reading.ts";
import { parseSeekTo } from "../../../interpreter/rewrite/seek.ts";
import type { Expression } from "../../../parser/ast.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { type DataType, isMap, isNullable } from "../../../types/index.ts";
import { TableDescriber } from "../../describe.ts";
import { parseShards } from "../../stream/prune.ts";
import { pointsOfShards } from "../../stream/read.ts";
import { Sharding } from "../../stream/sharding.ts";
import type { ReadRequest, Sink } from "../../table.ts";
import type { ExternalSettings } from "../settings.ts";
import { ExternalStream, type ExternalStreamArguments, registerExternalStreamType } from "../stream.ts";
import { awsRegion, kafkaConfig } from "./config.ts";
import { codeOf, translated } from "./errors.ts";
import { messageFacts, messageHeaders, messageKey, messageTime } from "./facts.ts";
import { type PartitionToRead, ReadFromKafkaStep } from "./read.ts";
import { KafkaSink } from "./sink.ts";
import { topicColumns } from "./source.ts";

const EARLIEST = -2;
const LATEST = -1;

const keyTypes = /^(bool|u?int(8|16|32|64)|float(32|64)|string|fixed_string)$/;
const texts: ReadonlySet<string> = new Set(["string", "fixed_string"]);
const withRegistry: ReadonlySet<string> = new Set(["ProtobufSingle", "Avro"]);

const invalid = (message: string): never => {
	throw new DbError("INVALID_SETTING_VALUE", message);
};

function checkKeyType(type: DataType, isAvro: boolean): void {
	const plain = isNullable(type) ? type.nested : type;
	if (isAvro ? texts.has(plain.id) : keyTypes.test(plain.id)) return;
	throw new DbError("ILLEGAL_COLUMN", `\`${messageKey}\` column does not support type ${plain.name}`);
}

function checkHeadersType(type: DataType): void {
	if (isMap(type) && texts.has(type.key.id) && texts.has(type.value.id)) return;
	throw new DbError("ILLEGAL_COLUMN", `\`${messageHeaders}\` column must have type of map(string, string)`);
}

/** A topic of Kafka or Redpanda. */
class KafkaStream extends ExternalStream {
	readonly kind = "KafkaExternalStream";
	readonly #context: QueryContext;
	readonly #config: KafkaConfig;
	readonly #sharding: Expression | undefined;
	/** For what has to be known about the topic, and for writing. Queries read with a client of their own. */
	#client: KafkaClient | undefined;
	#isStopped = false;

	constructor(given: ExternalStreamArguments) {
		super(given);
		this.#context = given.context;
		this.#sharding = given.args[0];
		this.#config = kafkaConfig(this.settings);
		awsRegion(this.settings);
	}

	override get virtuals(): readonly NameAndType[] {
		return messageFacts;
	}

	override get preferredColumn(): string {
		return "_tp_sn";
	}

	get topic(): string {
		return this.settings.string("topic");
	}

	get #timeout(): number {
		return this.settings.number("connection_timeout_ms");
	}

	override get hasOneMessagePerRow(): boolean {
		const { columns } = this.metadata;
		return [messageTime, messageKey, messageHeaders].some((name) => columns.has(name)) || super.hasOneMessagePerRow;
	}

	#checkClient(purpose: "consumer" | "producer"): Host {
		if (this.#isStopped) throw new DbError("ABORTED", "Kafka external stream is shutting down");
		const { host } = this.#context.engine;
		if (!host) throw new DbError("NOT_IMPLEMENTED", "There is no network to reach Kafka with");
		const config = this.#config;
		const problem = config.problem(purpose) ?? accessProblem(config, host);
		if (problem) throw new DbError("BAD_ARGUMENTS", `Failed to create kafka handle: ${problem}`);
		return host;
	}

	#newClient(): KafkaClient {
		return new KafkaClient({
			host: this.#checkClient("consumer"),
			config: this.#config,
			log: (level, message) => {
				if (level !== "debug") this.log(this.#context, level, message);
			},
		});
	}

	get #facts(): KafkaClient {
		this.#client ??= this.#newClient();
		return this.#client;
	}

	async #partitionCount(): Promise<number> {
		const { topic } = this;
		const timeout = this.#timeout;
		const { error, partitions } = await translated(this.#facts.topic(topic, timeout), ({ code }) => {
			return `Failed to get partition count of topic ${topic}, timeout_ms=${timeout}, error_code=, error_msg=${errorText(code)}`;
		});
		if (error !== 0) {
			throw new DbError(codeOf({ code: error } as KafkaError), `Failed to get partition count for topic=${topic}`);
		}
		return partitions.length;
	}

	/** The first offset of partitions, and the one that the next message will get. */
	#watermarks(partitions: readonly number[]): Promise<{ readonly low: number; readonly high: number }[]> {
		const timeout = this.#timeout;
		return translated(
			this.#facts.watermarks(this.topic, partitions, timeout),
			({ code }) =>
				`Failed to query watermark offsets topic=${this.topic} partition=${partitions[0]} timeout_ms=${timeout} error=${errorText(code)}`,
		);
	}

	override checkSettings(settings: ExternalSettings): void {
		this.#checkSettings(settings);
		const { columns } = this.metadata;
		if (!columns.has(messageKey) && !columns.has(messageHeaders)) return;
		if (settings.isChanged("one_message_per_row") && !settings.bool("one_message_per_row")) {
			const names = [messageTime, messageKey, messageHeaders].map((name) => `\`${name}\``).join(" / ");
			invalid(`\`one_message_per_row\` cannot be set to \`false\` when the ${names} column is defined`);
		}
	}

	#checkSettings(settings: ExternalSettings): void {
		const type = settings.string("type");
		if (settings.string("topic") === "") invalid(`Empty \`topic\` setting for ${type} external stream`);
		if (settings.string("message_key") !== "") {
			invalid("Setting `message_key` is deprecated, define the _tp_message_key column instead");
		}
		const url = settings.string("kafka_schema_registry_url");
		const keySchema = settings.string("message_key_schema_name");
		if (url !== "" && !withRegistry.has(settings.string("data_format")) && keySchema === "") {
			invalid(
				"Kafka external stream with schema registry only supports 'ProtobufSingle' or 'Avro' data formats, " +
					"or `message_key_schema_name` for Avro-encoded keys",
			);
		}
		if (keySchema !== "" && url === "") invalid("`message_key_schema_name` is only supported when `kafka_schema_registry_url` is set");
		if (this.metadata.columns.has(messageTime)) {
			throw new DbError(
				"ILLEGAL_COLUMN",
				`Column \`${messageTime}\` is a reserved virtual column for Kafka/Redpanda external streams and cannot be defined as a physical column`,
			);
		}
	}

	get #hasOwnSharding(): boolean {
		const expression = this.#sharding;
		return expression !== undefined && !(expression.kind === "function" && expression.name.toLowerCase() === "rand");
	}

	override async validate(): Promise<void> {
		// A stream with a column for keys or headers has one row per message, whatever the setting says.
		this.#checkSettings(this.settings);
		const { columns } = this.metadata;
		const headers = columns.get(messageHeaders);
		if (headers) checkHeadersType(headers.type);
		const key = columns.get(messageKey);
		if (key) {
			checkKeyType(key.type, this.settings.string("message_key_schema_name") !== "");
			if (this.#hasOwnSharding) invalid(`\`sharding_expr\` cannot be set when the \`${messageKey}\` column is defined`);
		}
		if ((await this.#partitionCount()) < 1) invalid(`Topic has no partitions, topic=${this.topic}`);
	}

	/** How messages are read and written, with the schemas of the registry that belong to the topic. */
	#format(context: QueryContext): ReturnType<ExternalStream["formatSettings"]> {
		const { settings, topic } = this;
		if (settings.string("kafka_schema_registry_url") === "") return this.formatSettings(context);
		const strategy = settings.string("schema_subject_name_strategy");
		const name = settings.string("schema_subject_name");
		if (strategy === "" || strategy === "TopicNameStrategy") return this.formatSettings(context, { subject: `${topic}-value` });
		if (name === "") throw new DbError("BAD_ARGUMENTS", `schema_subject_name must be provided when using ${strategy}`);
		const subject = strategy === "TopicRecordNameStrategy" ? `${topic}-${name}` : name;
		return this.formatSettings(context, { subject, hasOneSchema: true });
	}

	async #offsets(request: ReadRequest, shards: readonly number[]): Promise<number[]> {
		const { streaming, context } = request;
		const setting = context.settings.string("seek_to");
		const given = streaming ? streaming.seekTo : parseSeekTo(setting || "earliest", Date.now());
		const points = pointsOfShards(given, shards.length);
		if (points[0]!.by !== "time") return points.map(({ point }) => Number(point));
		const queries = points.map(({ point }, i) => ({ partition: shards[i]!, time: Number(point) }));
		return translated(this.#facts.listOffsets(this.topic, queries, this.#timeout), () => "Failed to fetch offsets for timestamps");
	}

	override async read(request: ReadRequest): Promise<PlanStep> {
		const { context, streaming } = request;
		const count = await this.#partitionCount();
		const setting = context.settings.string("shards");
		const shards = setting === "" ? Array.from({ length: count }, (_, i) => i) : parseShards(setting, count);
		const header = columnsOf(this, request.columns.length > 0 ? request.columns : ["_tp_sn"]);
		const offsets = await this.#offsets(request, shards);
		const marks = await this.#watermarks(shards);
		const partitions = shards.map((partition, i): PartitionToRead => {
			const { low, high } = marks[i]!;
			const offset = offsets[i]!;
			if (streaming) return offset === LATEST ? { partition, start: high, latest: high } : { partition, start: offset };
			if (low === high) return { partition, start: high, end: high, isEmpty: true };
			const start = offset >= 0 && offset < low ? low : offset === LATEST || offset > high ? high : offset === EARLIEST ? low : offset;
			return { partition, start, end: high };
		});
		return new ReadFromKafkaStep({
			topic: this.topic,
			format: this.dataFormat,
			settings: this.#format(context),
			columns: topicColumns(header, this.metadata.columns),
			partitions,
			streaming: streaming !== undefined,
			traffic: this.traffic,
			newConsumer: (): KafkaConsumer => this.#newClient().consumer(this.topic),
			watermarks: async (partition) => (await this.#watermarks([partition]))[0]!,
			log: (level, message) => this.log(context, level, message),
		});
	}

	#shardingFor(context: QueryContext): ((partitions: number) => Sharding) | undefined {
		const expression = this.#sharding;
		if (!expression) return undefined;
		const { actions, names } = new TableDescriber(this.metadata.columns, context).expressions([expression], true);
		const { type } = actions.get(names[0]!);
		if (this.#hasOwnSharding && !/^u?int(8|16|32|64)$/.test(type.id.replace(/^bool$/, "uint8"))) {
			throw new DbError("TYPE_MISMATCH", "Sharding key expression does not evaluate to an integer type");
		}
		return (partitions) => new Sharding(partitions, expression, actions, names[0]!);
	}

	override async write(context: QueryContext): Promise<Sink> {
		const { settings, dataFormat, topic } = this;
		if (settings.string("kafka_schema_registry_url") !== "" && dataFormat === "ProtobufSingle") {
			throw new DbError("NOT_IMPLEMENTED", "Write Protobuf data with schema registry is not supported");
		}
		if (settings.string("message_key_schema_name") !== "" && this.metadata.columns.has(messageKey)) {
			throw new DbError(
				"NOT_IMPLEMENTED",
				"Writing Avro-encoded message keys via schema registry is not yet supported. `message_key_schema_name` is currently read-only. " +
					`To write a plain-text message key, omit \`message_key_schema_name\` and insert a string into \`${messageKey}\` directly.`,
			);
		}
		this.#checkClient("producer");
		const partitions = await this.#partitionCount();
		const client = this.#facts;
		const isLasting = context.session.client.interface === "background";
		return new KafkaSink({
			header: this.metadata.columns.physical.map(({ name, type }) => ({ name, type })),
			producer: client.producer(topic),
			isStopped: () => client.isClosed,
			format: dataFormat,
			settings: this.#format(context),
			context,
			oneMessagePerRow: this.hasOneMessagePerRow,
			partitions,
			...(isLasting && {
				refresh: { interval: this.#config.number("topic.metadata.refresh.interval.ms"), count: () => this.#partitionCount() },
			}),
			sharding: this.#shardingFor(context),
			traffic: this.traffic,
			log: (level, message) => this.log(context, level, message),
		});
	}

	/** The number of messages, if each of them is a row. */
	override async countRows(settings: Settings): Promise<number | undefined> {
		if (!this.hasOneMessagePerRow) return undefined;
		const count = await this.#partitionCount();
		const setting = settings.string("shards");
		const shards = setting === "" ? Array.from({ length: count }, (_, i) => i) : parseShards(setting, count);
		const marks = await this.#watermarks(shards);
		return marks.reduce((sum, { low, high }) => sum + high - low, 0);
	}

	override shutdown(): void {
		this.#isStopped = true;
		this.#client?.close();
		this.#client = undefined;
	}
}

for (const name of ["kafka", "redpanda"]) {
	registerExternalStreamType(name, { create: (given) => new KafkaStream(given) });
}
