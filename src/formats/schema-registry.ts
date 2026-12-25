import { type ByteString, encodeUtf8 } from "../common/bstr.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { FormatServices, RegistryAddress } from "../common/format-services.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { servicesOf } from "./format-schema.ts";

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
			throw toDbError(error).addMessage(action);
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
		try {
			const version = await this.#ask(
				`subjects/${subject}/versions`,
				`while fetching subject versions for ${subject}`,
				(versions: number[]) => versions.at(-1),
			);
			const found = await this.#ask(
				`subjects/${subject}/versions/${version}`,
				`while fetching latest schema for subject ${subject}`,
				(answer: { id?: number; schema?: string }): RegisteredSchema | undefined => {
					const schema = textOfSchema(answer);
					return answer.id === undefined || schema === undefined ? undefined : { id: answer.id, schema };
				},
			);
			this.#schemas.set(found.id, found.schema);
			this.#subjects.set(subject, found.id);
			return found;
		} catch (error) {
			if ((error as { status?: number }).status !== 404) throw error;
			throw noSubject(subject);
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
