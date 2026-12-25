import type { ByteString } from "../../../common/bstr.ts";
import { DbError, toDbError } from "../../../common/errors.ts";
import { VERSION } from "../../../common/version.ts";
import { AvroDecoder } from "../../../formats/avro/decoder.ts";
import { parseRegistered } from "../../../formats/avro/input.ts";
import { showValue } from "../../../formats/avro/show.ts";
import { REGISTRY_HEAD, readSchemaId, registryOf, type SchemaRegistry } from "../../../formats/schema-registry.ts";
import type { FormatSettings } from "../../../serialization/index.ts";
import type { MessageList } from "./facts.ts";

/** Keys of messages that are values of Avro, with schemas from a server. They are given as JSON. */
export class AvroKeys {
	readonly #registry: SchemaRegistry;
	/** Why schemas cannot be had. */
	readonly #failures = new Map<number, unknown>();
	readonly #decoder = new AvroDecoder(new Uint8Array(0));

	constructor(settings: FormatSettings) {
		this.#registry = registryOf(settings);
	}

	/** Fetches the schemas that some messages need. */
	async prepare(list: MessageList): Promise<void> {
		const wanted = new Set<number>();
		list.each(({ bytes, keys }, row) => {
			const [start, end] = [keys[2 * row]!, keys[2 * row + 1]!];
			if (end - start >= REGISTRY_HEAD && bytes[start] === 0) wanted.add(readSchemaId(bytes, start, end));
		});
		this.#failures.clear();
		for (const id of wanted) await this.#registry.byId(id).catch((error) => this.#failures.set(id, error));
	}

	decode(key: Uint8Array): ByteString {
		try {
			const id = readSchemaId(key, 0, key.length);
			if (this.#failures.has(id)) throw this.#failures.get(id);
			const schema = parseRegistered(this.#registry, id, this.#registry.known(id)!, `while fetching schema id = ${id}`);
			this.#decoder.feed(key, REGISTRY_HEAD);
			return showValue(schema, this.#decoder);
		} catch (error) {
			throw new DbError("INCORRECT_DATA", `Failed to decode Avro message key: ${toDbError(error).display()} (version ${VERSION})`);
		}
	}
}
