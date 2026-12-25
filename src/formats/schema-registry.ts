import { type ByteString, encodeUtf8 } from "../common/bstr.ts";
import type { ByteReader } from "../common/bytes.ts";
import { DbError, SystemError, toDbError } from "../common/errors.ts";
import type { FormatServices, RegistryAddress } from "../common/format-services.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { servicesOf } from "./format-schema.ts";
import type { Awaitable, InputBlock } from "./input-format.ts";

/** Servers that keep the schemas of messages, as Confluent's Schema Registry does. A message begins with the number of its schema. */

/** Bytes before a message: a zero and the number of the schema. */
export const REGISTRY_HEAD = 5;

/** The number of the schema that a message is written with. */
export function readSchemaId(bytes: Uint8Array, position: number, end: number): number {
	if (end - position < REGISTRY_HEAD) {
		throw end === position
			? new DbError("ATTEMPT_TO_READ_AFTER_EOF", "Attempt to read after eof")
			: new DbError("INCORRECT_DATA", "Missing magic byte or schema identifier.");
	}
	const magic = bytes[position]!;
	if (magic !== 0) {
		throw new DbError(
			"INCORRECT_DATA",
			`Invalid magic byte before schema identifier. Must be zero byte, found 0x${magic.toString(16)} instead`,
		);
	}
	return new DataView(bytes.buffer, bytes.byteOffset + position + 1, 4).getUint32(0);
}

export interface RegisteredSchema {
	readonly id: number;
	readonly schema: ByteString;
}

/** Bytes of other letters than those of ASCII stand in the answer as they are. */
const textOfSchema = ({ schema }: { schema?: string }): ByteString | undefined =>
	schema === undefined ? undefined : encodeEscaped(schema);
/** Letters that JSON gives by their number get their bytes. */
const encodeEscaped = (text: string): ByteString => (/[^\0-\xff]/.test(text) ? encodeUtf8(text) : text);

export const noSubject = (subject: string): DbError =>
	new DbError("RESOURCE_NOT_FOUND", `Subject '${subject}' is not found in Kafka schema registry`);

/** Schemas of one server. What was asked for once is kept. */
export class SchemaRegistry {
	readonly #services: FormatServices;
	readonly #address: RegistryAddress;
	readonly #schemas = new Map<number, ByteString>();
	readonly #subjects = new Map<string, number>();

	constructor(services: FormatServices, address: RegistryAddress) {
		this.#services = services;
		this.#address = address;
	}

	/** `read` takes what is wanted from the answer, which is JSON. */
	async #ask<A, T>(path: string, action: string, read: (answer: A) => T | undefined): Promise<T> {
		try {
			const answer = await this.#services.askRegistry(this.#address, path);
			let value: unknown;
			try {
				value = JSON.parse(answer);
			} catch {
				throw new DbError("POCO_EXCEPTION", "JSON Exception: JSON parser error.");
			}
			const found = value && read(value as A);
			if (found === undefined || found === null) throw new DbError("POCO_EXCEPTION", "Invalid access: Can not convert empty value.");
			return found as T;
		} catch (error) {
			const known = error instanceof SystemError ? new DbError("POCO_EXCEPTION", error.message, { cause: error }) : toDbError(error);
			throw known.addMessage(action);
		}
	}

	/** The schema, if it is here already. */
	known(id: number): ByteString | undefined {
		return this.#schemas.get(id);
	}

	async byId(id: number): Promise<ByteString> {
		const known = this.#schemas.get(id);
		if (known !== undefined) return known;
		const text = await this.#ask(`schemas/ids/${id}`, `while fetching schema with id ${id}`, textOfSchema);
		this.#schemas.set(id, text);
		return text;
	}

	/** The newest schema of a subject that is here already. */
	knownOf(subject: string): RegisteredSchema | undefined {
		const id = this.#subjects.get(subject);
		return id === undefined ? undefined : { id, schema: this.#schemas.get(id)! };
	}

	/** The newest schema of a subject. */
	async latest(subject: string, refresh = false): Promise<RegisteredSchema> {
		const known = refresh ? undefined : this.knownOf(subject);
		if (known) return known;
		const versions = `subjects/${subject && `${subject}/`}versions`;
		const version = await this.#ask(versions, `while fetching subject versions for ${subject}`, (all: number[]) => all.at(-1));
		const found = await this.#ask(
			`${versions}/${version}`,
			`while fetching latest schema for subject ${subject}`,
			(answer: { id?: number; schema?: string }): RegisteredSchema | undefined => {
				const schema = textOfSchema(answer);
				return answer.id === undefined || schema === undefined ? undefined : { id: answer.id, schema };
			},
		);
		this.#schemas.set(found.id, found.schema);
		this.#subjects.set(subject, found.id);
		return found;
	}

	/** Like {@link latest}, but says it if there is no such subject. */
	async latestOf(subject: string, refresh = false): Promise<RegisteredSchema> {
		try {
			return await this.latest(subject, refresh);
		} catch (error) {
			throw (error as { status?: number }).status === 404 ? noSubject(subject) : error;
		}
	}
}

const registries = new WeakMap<FormatServices, Map<string, SchemaRegistry>>();

/** True if schemas come from a server. */
export const hasRegistry = ({ avro, registry }: FormatSettings): boolean => avro.registryUrl !== "" || registry.url !== "";

/** The server that the settings name. */
export function registryOf(settings: FormatSettings): SchemaRegistry {
	const { avro, registry } = settings;
	const { credentials, privateKeyFile, certificateFile, authorityLocation, skipsCertificateCheck } = registry;
	const url = (registry.url || avro.registryUrl).replace(/([^/])$/, "$1/");
	if (url === "") throw new DbError("BAD_ARGUMENTS", "Empty Schema Registry URL");
	const address = { url, credentials, privateKeyFile, certificateFile, authorityLocation, skipsCertificateCheck };
	const services = servicesOf(settings);
	let known = registries.get(services);
	if (!known) registries.set(services, (known = new Map()));
	const key = JSON.stringify(address);
	let found = known.get(key);
	if (!found) known.set(key, (found = new SchemaRegistry(services, address)));
	return found;
}

/** The schemas that the messages of an input name. Those that are not here yet are fetched before their messages are read. */
export class MessageSchemas {
	readonly registry: SchemaRegistry;
	/** The subject whose newest schema is the only one that messages may have. */
	readonly #subject: string | undefined;
	#only: number | undefined;
	/** The schema that is needed to go on. */
	#wanted: number | undefined;
	/** Why a schema could not be had. */
	#failure: unknown;

	constructor(settings: FormatSettings, subject?: string) {
		this.registry = registryOf(settings);
		this.#subject = subject;
	}

	async #fetch(): Promise<void> {
		if (this.#subject !== undefined && this.#only === undefined) this.#only = (await this.registry.latestOf(this.#subject)).id;
		const id = this.#wanted;
		if (id === undefined) return;
		this.#wanted = undefined;
		try {
			await this.registry.byId(id);
		} catch (error) {
			this.#failure = error;
		}
	}

	get #isReady(): boolean {
		return this.#wanted === undefined && (this.#subject === undefined || this.#only !== undefined);
	}

	/** Fetches what a message needs; gives nothing if that is here. */
	prepare({ bytes, position, end }: ByteReader): Promise<void> | undefined {
		if (end - position >= REGISTRY_HEAD && bytes[position] === 0) {
			const id = readSchemaId(bytes, position, end);
			if (this.registry.known(id) === undefined) this.#wanted = id;
		}
		return this.#isReady ? undefined : this.#fetch();
	}

	/** Reads a block with `next`, which stops at messages that need a schema. */
	read(next: () => Awaitable<InputBlock | undefined>): Awaitable<InputBlock | undefined> {
		if (!this.#isReady) return this.#fetch().then(() => this.read(next));
		const block = next();
		return block || this.#isReady ? block : this.read(next);
	}

	/** Takes the number of a schema from the start of a message. Without it, the message is not to be read, or not yet. */
	take(input: ByteReader): number | undefined {
		if (this.#failure !== undefined) {
			const failure = this.#failure;
			this.#failure = undefined;
			throw failure;
		}
		const id = readSchemaId(input.bytes, input.position, input.end);
		if (this.#only !== undefined && this.#only !== id) {
			input.position = input.end;
			return undefined;
		}
		if (this.registry.known(id) === undefined) {
			this.#wanted = id;
			return undefined;
		}
		input.position += REGISTRY_HEAD;
		return id;
	}
}
