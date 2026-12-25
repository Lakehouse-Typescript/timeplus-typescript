import { encodeUtf8, stringToBytes } from "../../common/bstr.ts";
import type { NatsConnection, NatsMessage } from "./connection.ts";
import { NatsError } from "./errors.ts";
import { statusOf } from "./headers.ts";

/** Streams that a server keeps: messages have numbers there, and a consumer knows which ones somebody has read. */

export type AckPolicy = "none" | "all" | "explicit";

export type DeliverPolicy = "all" | "last" | "new" | "by_start_sequence" | "by_start_time";

export interface ConsumerConfig {
	readonly name: string;
	/** The same name, if the server shall keep the consumer when nobody reads with it. */
	readonly durable_name?: string;
	readonly deliver_policy: DeliverPolicy;
	readonly opt_start_seq?: number | undefined;
	/** Nanoseconds since 1970. */
	readonly opt_start_time?: bigint | undefined;
	readonly ack_policy: AckPolicy;
	readonly filter_subject: string;
	readonly max_ack_pending?: number;
	/** Nanoseconds after which the server forgets a consumer that nobody reads with. */
	readonly inactive_threshold?: number;
}

export interface ConsumerInfo {
	readonly name: string;
	readonly config: Omit<ConsumerConfig, "opt_start_time"> & { readonly opt_start_time?: string };
	/** The last message that somebody got, or the one before the first that somebody will get. */
	readonly delivered: { readonly stream_seq: number };
	/** Number of messages that nobody got so far. */
	readonly num_pending: number;
}

export interface StreamInfo {
	readonly state: { readonly messages: number; readonly first_seq: number; readonly last_seq: number };
}

/** A message of a stream. */
export interface StreamMessage extends NatsMessage {
	readonly sequence: number;
	/** The number of all messages that the consumer has given to anybody. */
	readonly delivery: number;
	/** Milliseconds since 1970. */
	readonly time: number;
}

interface ApiError {
	readonly code: number;
	readonly err_code?: number;
	readonly description?: string;
}

const timeout = 5000;
const notFound: ReadonlySet<number | undefined> = new Set([10014, 10059]);
const alreadyThere: ReadonlySet<string> = new Set(["10013", "10105", "10148"]);

/** The time in the form that the server wants. */
function timeText(nanoseconds: bigint): string {
	const seconds = nanoseconds / 1_000_000_000n;
	const start = new Date(Number(seconds) * 1000).toISOString().slice(0, 19);
	return `${start}.${String(nanoseconds % 1_000_000_000n).padStart(9, "0")}Z`;
}

/** The facts that the server puts into the subject for answers, which has 9 parts or, with a domain, 12. */
function factsOf(message: NatsMessage): StreamMessage {
	const parts = message.reply.split(".");
	const first = parts.length > 9 ? 7 : 5;
	return {
		...message,
		sequence: Number(parts[first]),
		delivery: Number(parts[first + 1]),
		time: Math.floor(Number((parts[first + 2] ?? "").slice(0, -6))),
	};
}

export class JetStream {
	readonly connection: NatsConnection;

	constructor(connection: NatsConnection) {
		this.connection = connection;
	}

	/** Asks the server something. */
	async #ask<Answer>(subject: string, request?: object): Promise<Answer> {
		const body = stringToBytes(request ? encodeUtf8(JSON.stringify(request)) : "");
		return answerOf<Answer>(await this.connection.request(`$JS.API.${subject}`, body, timeout));
	}

	stream(name: string): Promise<StreamInfo> {
		return this.#ask(`STREAM.INFO.${name}`);
	}

	/** Nothing if there is none of the name. */
	async consumer(stream: string, name: string): Promise<ConsumerInfo | undefined> {
		try {
			return await this.#ask<ConsumerInfo>(`CONSUMER.INFO.${stream}.${name}`);
		} catch (error) {
			if (error instanceof NatsError && error.problem === "Not Found") return undefined;
			throw error;
		}
	}

	addConsumer(stream: string, config: ConsumerConfig): Promise<ConsumerInfo> {
		const { name, filter_subject, opt_start_time } = config;
		return this.#ask(`CONSUMER.CREATE.${stream}.${name}.${filter_subject}`, {
			stream_name: stream,
			config: { ...config, opt_start_time: opt_start_time && timeText(opt_start_time), replay_policy: "instant" },
		});
	}

	async deleteConsumer(stream: string, name: string): Promise<void> {
		await this.#ask(`CONSUMER.DELETE.${stream}.${name}`);
	}

	/** Uses the consumer of this name, or makes it. One that is there must do what is wanted. */
	async useConsumer(stream: string, wanted: ConsumerConfig): Promise<ConsumerInfo> {
		const known = await this.consumer(stream, wanted.name);
		if (known) return checked(known, wanted);
		try {
			return await this.addConsumer(stream, wanted);
		} catch (error) {
			if (!(error instanceof NatsError) || !alreadyThere.has(String(error.cause))) throw error;
			const other = await this.consumer(stream, wanted.name);
			if (!other) throw error;
			return checked(other, wanted);
		}
	}

	/** Sends a message, and is done when it is in a stream. */
	async publish(
		subject: string,
		payload: Uint8Array,
		headers?: Uint8Array,
	): Promise<{ readonly seq: number; readonly duplicate?: boolean }> {
		return answerOf(await this.connection.request(subject, payload, timeout, headers));
	}
}

function answerOf<Answer>({ payload }: NatsMessage): Answer {
	const { error, ...answer } = JSON.parse(new TextDecoder().decode(payload)) as Answer & { error?: ApiError };
	if (!error) return answer as Answer;
	const { err_code, description } = error;
	throw new NatsError(notFound.has(err_code) ? "Not Found" : "Error", description, { cause: err_code });
}

/** Throws if a consumer reads something else than what is wanted. */
function checked(found: ConsumerInfo, wanted: ConsumerConfig): ConsumerInfo {
	const { config } = found;
	const differ = (name: keyof ConsumerConfig, given: unknown, real: unknown): never => {
		throw new NatsError("Error", `configuration requests ${name} to be '${given}', but consumer's value is '${real}'`);
	};
	if (config.filter_subject && config.filter_subject !== wanted.filter_subject) {
		throw new NatsError("Error", `subject '${wanted.filter_subject}' does not match consumer filter subject '${config.filter_subject}'.`);
	}
	for (const name of ["durable_name", "deliver_policy", "opt_start_seq", "ack_policy", "max_ack_pending"] as const) {
		if (wanted[name] !== undefined && wanted[name] !== config[name]) differ(name, wanted[name], config[name]);
	}
	const time = wanted.opt_start_time && Date.parse(timeText(wanted.opt_start_time));
	if (time && time !== Date.parse(config.opt_start_time ?? "")) differ("opt_start_time", wanted.opt_start_time, config.opt_start_time);
	return found;
}

export interface PullOptions {
	readonly stream: string;
	readonly consumer: string;
	/** So many messages are asked for at once. */
	readonly batch: number;
	/** Milliseconds that the server keeps a request that it has no messages for. */
	readonly patience: number;
	/** Does not wait for messages that are not there yet. */
	readonly isFinite: boolean;
	/**
	 * Nobody else uses the consumer. Then this asks for more while the last messages have not been taken, and fails if a message has got
	 * lost on its way.
	 */
	readonly isAlone: boolean;
}

/** Milliseconds that an answer may take. */
const slack = 2000;

/** Messages that a consumer asks for, in the order in which they come. */
export class Pull {
	readonly #jetStream: JetStream;
	readonly #options: PullOptions;
	readonly #inbox: string;
	readonly #ends: (() => void)[];
	#messages: StreamMessage[] = [];
	#error: NatsError | undefined;
	/** The number of the request that is open, and how many messages it can still bring. */
	#request = 0;
	#open = 0;
	#deadline = 0;
	#lastDelivery = 0;
	#wake: (() => void) | undefined;
	/** No message was there for the last request. */
	#isEmpty = false;
	#hadMessages = false;

	constructor(jetStream: JetStream, options: PullOptions) {
		this.#jetStream = jetStream;
		this.#options = options;
		const { connection } = jetStream;
		this.#inbox = connection.newInbox();
		this.#ends = [
			connection.subscribe(`${this.#inbox}.*`, (message) => this.#take(message)),
			// What was on its way is lost with the connection.
			connection.watch(() => this.#fail(new NatsError(connection.isClosed ? "Connection Closed" : "Connection Disconnected"))),
		];
	}

	/** True if there was nothing left to read. */
	get isEmpty(): boolean {
		return this.#isEmpty && this.#messages.length === 0;
	}

	#fail(error: NatsError): void {
		this.#error ??= error;
		this.#wake?.();
	}

	#ask(): void {
		const { stream, consumer, batch, patience, isFinite } = this.#options;
		const { connection } = this.#jetStream;
		const now = Date.now();
		// Requests are sent again when the connection is back, and there is nobody to answer until then.
		if (!connection.isConnected) this.#deadline = now + patience + slack;
		if (this.#open > 0) {
			// A server says that a request is over, but nobody answers for a consumer that is gone.
			if (now > this.#deadline) this.#fail(new NatsError("Timeout", `The consumer ${consumer} does not answer`));
			return;
		}
		this.#request++;
		this.#open = batch;
		this.#hadMessages = false;
		this.#deadline = now + (isFinite ? 0 : patience) + slack;
		const wish = JSON.stringify({ batch, ...(isFinite ? { no_wait: true } : { expires: patience * 1e6 }) });
		const reply = `${this.#inbox}.${this.#request}`;
		connection.publish(`$JS.API.CONSUMER.MSG.NEXT.${stream}.${consumer}`, stringToBytes(wish), { reply });
	}

	#take(message: NatsMessage): void {
		const { headers, payload, subject } = message;
		const status = headers && payload.length === 0 ? statusOf(headers) : undefined;
		if (!status) {
			const { isAlone, batch } = this.#options;
			const found = factsOf(message);
			this.#open--;
			this.#hadMessages = true;
			if (isAlone && found.delivery !== ++this.#lastDelivery) this.#fail(new NatsError("Mismatch", "Messages have got lost"));
			if (this.#error) return;
			this.#messages.push(found);
			this.#wake?.();
			if (isAlone && this.#open === 0 && this.#messages.length <= batch) this.#ask();
			return;
		}
		if (status.code === 100 || Number(subject.slice(subject.lastIndexOf(".") + 1)) !== this.#request) return;
		const { code, text } = status;
		this.#open = 0;
		if (code === 404 || code === 408) this.#isEmpty = !this.#hadMessages;
		// Messages that have not been acknowledged yet are in the way.
		else if (code !== 409 || !(this.#hadMessages || /MaxAckPending/i.test(text))) {
			this.#fail(new NatsError(code === 409 ? "Limit reached" : code === 503 ? "No responders available for request" : "Error", text));
		}
		this.#wake?.();
	}

	/** Waits until there are messages, or nothing more will come, or the time is over. */
	async wait(milliseconds: number): Promise<void> {
		const end = Date.now() + milliseconds;
		while (this.#messages.length === 0 && !this.#error) {
			this.#ask();
			const rest = end - Date.now();
			if (rest <= 0) return;
			await new Promise<void>((done) => {
				const timer = setTimeout(done, rest);
				this.#wake = () => {
					clearTimeout(timer);
					done();
				};
				if (this.#error) this.#wake();
			});
			this.#wake = undefined;
			if (this.isEmpty) return;
		}
	}

	/** Takes the next messages. Throws if there are none because something is wrong. */
	take(most: number): StreamMessage[] {
		if (this.#messages.length === 0 && this.#error) throw this.#error;
		return this.#messages.splice(0, most);
	}

	/** Tells the server that a message has come. */
	acknowledge({ reply }: StreamMessage): void {
		this.#jetStream.connection.publish(reply, stringToBytes("+ACK"));
	}

	/** Gives messages back that nobody has taken. */
	close(): void {
		const { connection } = this.#jetStream;
		if (connection.isClosed) return;
		for (const end of this.#ends) end();
		for (const { reply } of this.#messages.splice(0)) connection.publish(reply, stringToBytes("-NAK"));
	}
}
