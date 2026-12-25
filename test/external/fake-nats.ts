import { bytesToString, stringToBytes } from "../../src/common/bstr.ts";
import { type Connection, ConnectionError, type Host } from "../../src/connectors/host.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { pipe } from "./pipe.ts";

interface Kept {
	readonly subject: string;
	readonly headers: string;
	readonly payload: string;
	readonly time: number;
}

/** Sends something to an inbox; a message of the stream keeps the subject that it was `shown` with. */
interface Answer {
	(to: string, payload: string, headers?: string, reply?: string, shown?: string): void;
	/** Whether anybody listens. */
	hears(to: string): boolean;
}

interface Consumer {
	readonly config: { readonly name: string; readonly filter_subject: string; readonly opt_start_seq?: number };
	/** The last message that it has given. */
	at: number;
	delivery: number;
}

const matches = (subject: string, filter: string): boolean => {
	const parts = subject.split(".");
	const wanted = filter.split(".");
	const isLong = wanted.at(-1) === ">";
	return (
		(isLong ? parts.length >= wanted.length : parts.length === wanted.length) &&
		wanted.every((part, i) => part === "*" || part === ">" || part === parts[i])
	);
};

/** A server with one stream for the subjects `a.*`, that knows just what the client asks for. */
export class FakeNats implements Host {
	readonly files = new MemoryFiles();
	readonly environment = {};
	readonly name = "test";
	readonly messages: Kept[] = [];
	readonly consumers = new Map<string, Consumer>();
	/** Names of all requests but those for messages, in their order. */
	readonly requests: string[] = [];
	readonly #ends = new Set<Connection>();

	put(subject: string, payload: string, headers = ""): number {
		return this.messages.push({ subject, payload, headers, time: 1_700_000_000_000 + this.messages.length * 1000 });
	}

	fetchWith(): typeof fetch {
		return () => Promise.reject(new Error("There is no HTTP"));
	}

	fullPath(path: string): string {
		return path;
	}

	/** Every client has to connect again. */
	breakAll(): void {
		for (const end of this.#ends) end.close();
		this.#ends.clear();
	}

	async connect({ port }: { readonly port: number }): Promise<Connection> {
		if (port !== 4222) throw new ConnectionError("refused", "Nobody is there");
		const [client, server] = pipe();
		void this.#serve(server);
		return client;
	}

	async #serve(end: Connection): Promise<void> {
		this.#ends.add(end);
		const inboxes: [subject: string, id: string][] = [];
		const say = (text: string): void => void end.write(stringToBytes(text));
		const inboxOf = (to: string): string | undefined => inboxes.find(([subject]) => matches(to, subject))?.[1];
		const answer: Answer = (to, payload, headers = "", reply = "", shown = to) => {
			const id = inboxOf(to);
			if (id === undefined) return;
			const start = `${shown} ${id} ${reply && `${reply} `}`;
			if (headers) say(`HMSG ${start}${headers.length} ${headers.length + payload.length}\r\n${headers}${payload}\r\n`);
			else say(`MSG ${start}${payload.length}\r\n${payload}\r\n`);
		};
		answer.hears = (to) => this.#ends.has(end) && inboxOf(to) !== undefined;
		say(`INFO {"server_id":"x","headers":true,"max_payload":1000000}\r\n`);
		let text = "";
		for (let chunk = await end.read(); chunk; chunk = await end.read()) {
			text += bytesToString(chunk);
			for (let line = text.indexOf("\r\n"); line >= 0; line = text.indexOf("\r\n")) {
				const [verb, subject = "", ...rest] = text.slice(0, line).split(/ +/);
				if (verb === "PING") say("PONG\r\n");
				else if (verb === "SUB") inboxes.push([subject, rest.at(-1)!]);
				if (verb !== "PUB" && verb !== "HPUB") {
					text = text.slice(line + 2);
					continue;
				}
				const size = Number(rest.at(-1));
				if (text.length < line + size + 4) break;
				const head = verb === "HPUB" ? Number(rest.at(-2)) : 0;
				const body = text.slice(line + 2, line + 2 + size);
				text = text.slice(line + size + 4);
				const reply = rest.length > (verb === "HPUB" ? 2 : 1) ? rest[0]! : "";
				this.#hear(subject, body.slice(head), body.slice(0, head), reply, answer);
			}
		}
		this.#ends.delete(end);
	}

	#hear(subject: string, payload: string, headers: string, reply: string, answer: Answer): void {
		if (subject.startsWith("$JS.ACK.") || subject.startsWith("-")) return;
		if (!subject.startsWith("$JS.API.")) {
			if (matches(subject, "a.*")) answer(reply, JSON.stringify({ stream: "S", seq: this.put(subject, payload, headers) }));
			else answer(reply, "", "NATS/1.0 503\r\n\r\n");
			return;
		}
		const [area, action, stream, name = ""] = subject.slice(8).split(".");
		const request = `${area}.${action}`;
		const consumer = this.consumers.get(name);
		const missing = JSON.stringify({ error: { code: 404, err_code: 10059, description: "not found" } });
		if (request === "CONSUMER.MSG") {
			this.#give(this.consumers.get(subject.split(".")[6]!), JSON.parse(payload), reply, answer);
			return;
		}
		this.requests.push(`${request} ${name || stream}`);
		if (stream === "S" && request === "STREAM.INFO") {
			answer(reply, JSON.stringify({ state: { messages: this.messages.length, first_seq: 1, last_seq: this.messages.length } }));
			return;
		}
		if (stream !== "S" || (request !== "CONSUMER.CREATE" && !consumer)) {
			answer(reply, missing);
			return;
		}
		if (request === "CONSUMER.CREATE") {
			const { config } = JSON.parse(payload) as { config: Consumer["config"] };
			this.consumers.set(name, { config, at: (config.opt_start_seq ?? 1) - 1, delivery: 0 });
		} else if (request === "CONSUMER.DELETE") this.consumers.delete(name);
		const { config, at } = this.consumers.get(name) ?? consumer!;
		answer(reply, JSON.stringify({ name, config, delivered: { stream_seq: at } }));
	}

	async #give(
		consumer: Consumer | undefined,
		wish: { readonly batch: number; readonly no_wait?: boolean; readonly expires?: number },
		reply: string,
		answer: Answer,
	): Promise<void> {
		if (!consumer) return answer(reply, "", "NATS/1.0 503\r\n\r\n");
		const { config } = consumer;
		const end = Date.now() + (wish.expires ?? 0) / 1e6;
		let given = 0;
		while (given < wish.batch) {
			// The server gives nothing to those who have gone.
			if (!answer.hears(reply)) return;
			const found = this.messages[consumer.at];
			if (!found) {
				if (wish.no_wait || Date.now() >= end) break;
				await new Promise((done) => setTimeout(done, 5));
				continue;
			}
			consumer.at++;
			if (!matches(found.subject, config.filter_subject)) continue;
			given++;
			const about = `$JS.ACK.S.${config.name}.1.${consumer.at}.${++consumer.delivery}.${found.time}000000.0`;
			answer(reply, found.payload, found.headers, about, found.subject);
		}
		if (given < wish.batch) answer(reply, "", given > 0 ? "NATS/1.0 408 Request Timeout\r\n\r\n" : "NATS/1.0 404 No Messages\r\n\r\n");
	}
}
