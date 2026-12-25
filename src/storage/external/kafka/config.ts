import { DbError } from "../../../common/errors.ts";
import { KafkaConfig, KafkaConfigError } from "../../../connectors/kafka/config.ts";
import type { ExternalSettings } from "../settings.ts";

/** Turns the settings of an external stream into the properties of a client for Kafka. */

/** Properties that cannot be given with the setting `properties`, since others stand for them or they are of no use. */
const unsupported: ReadonlySet<string> = new Set(
	[
		"builtin.features metadata.broker.list bootstrap.servers enabled_events error_cb throttle_cb stats_cb log_cb log.queue",
		"enable.random.seed background_event_cb socket_cb connect_cb closesocket_cb open_cb resolve_cb opaque default_topic_conf",
		"internal.termination.signal api.version.request security.protocol ssl_key ssl_certificate ssl_ca ssl_engine_callback_data",
		"ssl.certificate.verify_cb sasl.mechanisms sasl.mechanism sasl.username sasl.password oauthbearer_token_refresh_cb",
		"plugin.library.paths interceptors group.id group.instance.id enable.auto.commit enable.auto.offset.store consume_cb",
		"rebalance_cb offset_commit_cb enable.partition.eof dr_cb dr_msg_cb partitioner_cb msg_order_cmp produce.offset.report",
		"auto.commit.enable auto.commit.interval.ms auto.offset.reset offset.store.path offset.store.sync.interval.ms",
		"offset.store.method",
	].flatMap((line) => line.split(" ")),
);

const invalid = (message: string): never => {
	throw new DbError("INVALID_SETTING_VALUE", message);
};

/** `a=1;b=2` as pairs. */
export function parsePairs(text: string): [string, string][] {
	return text
		.split(";")
		.filter((part) => /[^ \t\n\v\f\r]/.test(part))
		.map((part) => {
			const equal = part.indexOf("=");
			if (equal <= 0 || equal === part.length - 1) invalid(`Invalid property \`${part}\`, expected format: <key>=<value>.`);
			return [part.slice(0, equal).trimStart(), part.slice(equal + 1).trimEnd()];
		});
}

export const usesSasl = (protocol: string): boolean => /^sasl_/i.test(protocol);
export const usesTls = (protocol: string): boolean => /ssl$/i.test(protocol);

/** The region in the name of a broker such as `b-1.x.y.c2.kafka.us-east-1.amazonaws.com:9098`. */
function regionOf(brokers: string): string {
	const last = brokers.replace(/:[^:]*$/, "");
	return /\.([^.]*)\.amazonaws\.com$/.exec(last)?.[1] ?? "";
}

export const awsMechanism = "AWS_MSK_IAM";

/** The region to log in to if IAM of AWS does that; nothing if it does not. */
export function awsRegion(settings: ExternalSettings): string | undefined {
	if (!usesSasl(settings.string("security_protocol")) || settings.string("sasl_mechanism") !== awsMechanism) return undefined;
	const region = settings.string("region") || regionOf(settings.string("brokers"));
	return region || invalid("Cannot extracted region from brokers, please use the `region` setting");
}

export function kafkaConfig(settings: ExternalSettings): KafkaConfig {
	const brokers = settings.string("brokers");
	if (brokers === "") invalid("Empty `brokers` setting for kafka external stream");
	const config = new KafkaConfig();
	const set = (name: string, value: string): void => {
		try {
			config.set(name, value);
		} catch (error) {
			if (!(error instanceof KafkaConfigError)) throw error;
			const place = `Failed to set kafka property \`${name}\` with value \`${value}\``;
			throw new DbError("INVALID_CONFIG_PARAMETER", `${place} error_code=${error.kind} error_msg=${error.message}`);
		}
	};
	set("enable.idempotence", "true");
	set("message.timeout.ms", "0");
	set("auto.offset.reset", "earliest");
	for (const [name, value] of parsePairs(settings.string("properties"))) {
		if (unsupported.has(name)) invalid(`Unsupported property ${name}`);
		set(name, value);
	}
	set("bootstrap.servers", brokers);
	const protocol = settings.string("security_protocol");
	set("security.protocol", protocol);
	if (usesSasl(protocol)) {
		const mechanism = settings.string("sasl_mechanism") || "PLAIN";
		set("sasl.mechanism", mechanism === awsMechanism ? "OAUTHBEARER" : mechanism);
		for (const name of ["username", "password"]) if (settings.string(name)) set(`sasl.${name}`, settings.string(name));
	}
	if (usesTls(protocol)) {
		set("enable.ssl.certificate.verification", settings.bool("skip_ssl_cert_check") ? "false" : "true");
		if (settings.string("ssl_ca_pem")) set("ssl.ca.pem", settings.string("ssl_ca_pem"));
		else if (settings.string("ssl_ca_cert_file")) set("ssl.ca.location", settings.string("ssl_ca_cert_file"));
	}
	return config;
}
