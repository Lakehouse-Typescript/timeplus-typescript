import { type KafkaProperty, kafkaProperties } from "./properties-list.ts";

/** Settings of a Kafka client with the names, checks and messages of librdkafka. */

/** A property that is not there, or a value that it cannot have. */
export class KafkaConfigError extends Error {
	readonly kind: "RD_KAFKA_CONF_UNKNOWN" | "RD_KAFKA_CONF_INVALID";

	constructor(kind: KafkaConfigError["kind"], message: string) {
		super(message);
		this.name = "KafkaConfigError";
		this.kind = kind;
	}
}

type Scope = KafkaProperty["scope"];

const byName = new Map<string, KafkaProperty>();
for (const property of kafkaProperties) byName.set(`${property.scope}.${property.name}`, property);

/** Follows other names to the property itself. */
function find(scope: Scope, name: string): KafkaProperty | undefined {
	const property = byName.get(`${scope}.${name}`);
	return property?.of === undefined ? property : find(scope, property.of);
}

const invalid = (message: string): KafkaConfigError => new KafkaConfigError("RD_KAFKA_CONF_INVALID", message);
const partitioners = ["random", "consistent", "consistent_random", "murmur2", "murmur2_random", "fnv1a", "fnv1a_random"];
const brokerVersion = /^(0\.(9|8\.[012]))|^(0\.\d{2,}|[1-9])/;
const truths = new Map([
	["true", 1],
	["t", 1],
	["1", 1],
	["false", 0],
	["f", 0],
	["0", 0],
]);

/** The value that a text stands for, or an error. */
function parse(property: KafkaProperty, text: string, old: string | number | undefined): string | number {
	const { name, kind, options = [], least = 0, most = 0 } = property;
	if (property.unsupported) throw invalid(`Configuration property "${name}" not supported in this build: ${property.unsupported}`);
	const isEmpty = text === "";
	const option = (value: string) => options.find(([known]) => known.toLowerCase() === value.toLowerCase());
	const checkOption = ([value, , reason]: readonly [string, number, string?]): void => {
		if (reason) throw invalid(`Unsupported value "${value}" for configuration property "${name}": ${reason}`);
	};
	const outside = (value: number): KafkaConfigError =>
		invalid(`Configuration property "${name}" value ${value} is outside allowed range ${least}..${most}\n`);
	switch (kind) {
		case "str":
		case "kstr":
		case "patlist": {
			const value = kind === "str" ? text.trimStart() : text;
			const isWrong =
				(name === "partitioner" && !partitioners.includes(value)) || (name === "broker.version.fallback" && !brokerVersion.test(value));
			if (isWrong) throw invalid(`Invalid value for configuration property "${name}": ${isEmpty ? "(null)" : value}`);
			return value;
		}
		case "bool": {
			if (isEmpty) throw invalid(`Bool configuration property "${name}" cannot be set to empty value`);
			const value = truths.get(text.toLowerCase());
			if (value === undefined) throw invalid(`Expected bool value for "${name}": true or false`);
			return value;
		}
		case "int": {
			if (isEmpty) throw invalid(`Integer configuration property "${name}" cannot be set to empty value`);
			const [, sign, digits] = /^\s*([+-]?)(0x[0-9a-f]+|\d+)/i.exec(text) ?? [];
			let value: number;
			if (digits !== undefined) {
				const isOctal = /^0[0-7]+$/.test(digits);
				value = (Number.parseInt(digits, isOctal ? 8 : digits.startsWith("0x") ? 16 : 10) * (sign === "-" ? -1 : 1)) | 0;
			} else {
				const found = option(text);
				if (!found) throw invalid(`Invalid value for configuration property "${name}"`);
				checkOption(found);
				value = found[1];
			}
			if (value < least || value > most) throw outside(value);
			return value;
		}
		case "dbl": {
			if (isEmpty) throw invalid(`Float configuration property "${name}" cannot be set to empty value`);
			const value = Number.parseFloat(text);
			if (Number.isNaN(value)) throw invalid(`Invalid value for configuration property "${name}"`);
			if (value < least || value > most) throw outside(value);
			return value;
		}
		case "s2i":
		case "s2f": {
			if (isEmpty) throw invalid(`Configuration property "${name}" cannot be set to empty value`);
			let value = kind === "s2f" ? Number(old ?? 0) : 0;
			for (const part of kind === "s2f" ? text.split(",") : [text]) {
				const trimmed = part.trim();
				const word = kind === "s2f" ? trimmed.replace(/^[+-]/, "") : trimmed;
				if (word === "") continue;
				const found = option(word);
				if (!found) throw invalid(`Invalid value "${word}" for configuration property "${name}"`);
				checkOption(found);
				value = kind === "s2i" ? found[1] : trimmed.startsWith("-") ? value & ~found[1] : value | found[1];
			}
			return value;
		}
		case "ptr":
			throw invalid(`Property "${name}" must be set through dedicated .._set_..() function`);
		case "internal":
			throw invalid(`Internal property "${name}" not settable`);
		default:
			throw invalid(property.message ?? "");
	}
}

export class KafkaConfig {
	readonly #values = new Map<KafkaProperty, string | number>();

	/** Sets a property of the client, or else one of topics. */
	set(name: string, text: string): void {
		const property = find("global", name) ?? find("topic", name);
		if (!property) throw new KafkaConfigError("RD_KAFKA_CONF_UNKNOWN", `No such configuration property: "${name}"`);
		this.#values.set(property, parse(property, text, this.#values.get(property)));
	}

	#get(name: string, scope?: Scope): string | number | undefined {
		const property = scope ? find(scope, name) : (find("global", name) ?? find("topic", name));
		return property && (this.#values.get(property) ?? property.value);
	}

	number(name: string, scope?: Scope): number {
		return Number(this.#get(name, scope) ?? 0);
	}

	string(name: string): string {
		return String(this.#get(name) ?? "");
	}

	bool(name: string): boolean {
		return this.number(name) !== 0;
	}

	isChanged(name: string): boolean {
		const property = find("global", name) ?? find("topic", name);
		return property !== undefined && this.#values.has(property);
	}

	/** What is wrong with the properties taken together, for a client that only writes or only reads. */
	problem(kind: "producer" | "consumer"): string | undefined {
		const isSet = (name: string): boolean => this.isChanged(name);
		if (this.string("ssl.keystore.location") && !this.string("ssl.keystore.password")) {
			return "`ssl.keystore.password` is mandatory when `ssl.keystore.location` is set";
		}
		if (kind === "consumer") {
			if (this.number("group.protocol") === 0) {
				if (this.number("max.poll.interval.ms") < this.number("session.timeout.ms")) {
					return "`max.poll.interval.ms`must be >= `session.timeout.ms`";
				}
			} else {
				if (isSet("session.timeout.ms"))
					return "`session.timeout.ms` is not supported for `group.protocol=consumer`. It is defined broker side";
				if (isSet("partition.assignment.strategy")) {
					return "`partition.assignment.strategy` is not supported for `group.protocol=consumer`. Use `group.remote.assignor` instead";
				}
				if (isSet("group.protocol.type")) return "`group.protocol.type` is not supported for `group.protocol=consumer`";
				if (isSet("heartbeat.interval.ms")) {
					return "`heartbeat.interval.ms` is not supported for `group.protocol=consumer`. It is defined broker side";
				}
			}
			if (isSet("fetch.max.bytes") && this.number("fetch.max.bytes") < this.number("message.max.bytes")) {
				return "`fetch.max.bytes` must be >= `message.max.bytes`";
			}
			if (isSet("receive.message.max.bytes") && this.fetchMaxBytes + 512 > this.number("receive.message.max.bytes")) {
				return "`receive.message.max.bytes` must be >= `fetch.max.bytes` + 512";
			}
		} else {
			const isIdempotent = this.bool("enable.idempotence");
			const isTransactional = this.string("transactional.id") !== "";
			if (isTransactional) {
				if (!isIdempotent) return "`transactional.id` requires `enable.idempotence=true`";
				if (isSet("socket.timeout.ms") && this.number("transaction.timeout.ms") + 100 < this.number("socket.timeout.ms")) {
					return "`socket.timeout.ms` must be set <= `transaction.timeout.ms` + 100";
				}
			}
			if (isIdempotent) {
				if (isSet("max.in.flight") && this.number("max.in.flight") > 5) {
					return "`max.in.flight` must be set <= 5 when `enable.idempotence` is true";
				}
				if (isSet("retries") && this.number("retries") < 1) return "`retries` must be set >= 1 when `enable.idempotence` is true";
				if (this.number("queue.buffering.backpressure.threshold") > 1) {
					return "`queue.buffering.backpressure.threshold` must be set to 1 when `enable.idempotence` is true";
				}
			} else if (this.bool("enable.gapless.guarantee")) return "`enable.gapless.guarantee` requires `enable.idempotence` to be enabled";
		}
		if (this.number("reconnect.backoff.max.ms") < this.number("reconnect.backoff.ms")) {
			return "`reconnect.backoff.max.ms` must be >= `reconnect.backoff.ms`";
		}
		if (kind !== "producer") return undefined;
		const timeout = this.number("message.timeout.ms");
		if (timeout !== 0 && timeout <= this.number("linger.ms") && isSet("linger.ms")) {
			return "`message.timeout.ms` must be greater than `linger.ms`";
		}
		if (!this.bool("enable.idempotence")) return undefined;
		if (isSet("acks") && this.number("acks") !== -1) return "`acks` must be set to `all` when `enable.idempotence` is true";
		if (this.number("queuing.strategy") !== 0) return "`queuing.strategy` must be set to `fifo` when `enable.idempotence` is true";
		if (this.string("transactional.id") !== "" && timeout > this.number("transaction.timeout.ms")) {
			return "`message.timeout.ms` must be set <= `transaction.timeout.ms`";
		}
		return undefined;
	}

	/** Most bytes of an answer to a fetch, at least one whole message. */
	get fetchMaxBytes(): number {
		const own = this.number("fetch.max.bytes");
		if (this.isChanged("fetch.max.bytes")) return own;
		return Math.max(Math.min(own, this.number("queued.max.messages.kbytes") * 1024), this.number("message.max.bytes"));
	}
}
