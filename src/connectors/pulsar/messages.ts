import { decompress, lz4DecompressInto, snappyDecompress } from "../../common/compression/index.ts";
import { BigEndianReader } from "../big-endian.ts";
import { type Content, type MessageIdData, type MessageMetadata, readSingleMetadata, type SingleMetadata } from "./protocol.ts";

/** Messages as they are read from a topic. */

/** The place of a message. A message that is not part of a batch has the index -1. */
export interface MessageId {
	readonly ledger: bigint;
	readonly entry: bigint;
	readonly partition: number;
	readonly batchIndex: number;
}

export const earliest: MessageId = { ledger: -1n, entry: -1n, partition: -1, batchIndex: -1 };
const most = (1n << 63n) - 1n;
export const latest: MessageId = { ledger: most, entry: most, partition: -1, batchIndex: -1 };

export function toMessageId({ ledger = 0n, entry = 0n, partition = -1, batchIndex = -1 }: MessageIdData): MessageId {
	return { ledger, entry, partition, batchIndex };
}

/** Which of two messages of a topic comes first. */
export function compareIds(a: MessageId, b: MessageId): number {
	if (a.ledger !== b.ledger) return a.ledger < b.ledger ? -1 : 1;
	if (a.entry !== b.entry) return a.entry < b.entry ? -1 : 1;
	return a.batchIndex - b.batchIndex;
}

export const showId = ({ ledger, entry, partition, batchIndex }: MessageId): string => `(${ledger},${entry},${partition},${batchIndex})`;

export type Properties = readonly (readonly [name: string, value: string])[];

export interface PulsarMessage {
	readonly id: MessageId;
	readonly payload: Uint8Array;
	readonly key: string | undefined;
	readonly properties: Properties;
	/** Milliseconds since 1970 when it was sent. */
	readonly publishTime: number;
	/** Milliseconds since 1970 that the sender gives, or 0. */
	readonly eventTime: number;
	/** The number of the message in its topic, or -1 if the broker does not count them. */
	readonly index: number;
}

const codecs = { none: 0, lz4: 1, zlib: 2, zstd: 3, snappy: 4 } as const;

function unpacked(payload: Uint8Array, { compression = codecs.none, uncompressedSize = 0 }: MessageMetadata): Uint8Array {
	switch (compression) {
		case codecs.none:
			return payload;
		case codecs.lz4: {
			const bytes = new Uint8Array(uncompressedSize);
			if (uncompressedSize > 0 && !lz4DecompressInto(payload, 0, payload.length, bytes, 0, uncompressedSize)) {
				throw new Error("The compressed bytes are damaged");
			}
			return bytes;
		}
		case codecs.zlib:
			return decompress("deflate", payload);
		case codecs.zstd:
			return decompress("zstd", payload);
		case codecs.snappy:
			return snappyDecompress(payload);
		default:
			throw new Error(`Unknown compression ${compression}`);
	}
}

const noProperties: Properties = [];

/** The properties in the order of their names. The first one of a name counts. */
function propertiesOf({ properties }: MessageMetadata | SingleMetadata): Properties {
	if (!properties) return noProperties;
	const values = new Map<string, string>();
	for (const { key = "", value = "" } of properties) if (!values.has(key)) values.set(key, value);
	return [...values].sort(([a], [b]) => (a < b ? -1 : 1));
}

interface Chunks {
	readonly parts: Uint8Array[];
	readonly count: number;
}

/** Makes messages out of what a broker sends: takes batches apart and puts large messages together. */
export class MessageReader {
	readonly #chunks = new Map<string, Chunks>();
	readonly #log: (message: string) => void;

	constructor(log: (message: string) => void) {
		this.#log = log;
	}

	/** Forgets the parts of messages that are not complete. */
	reset(): void {
		this.#chunks.clear();
	}

	/** Gives the messages in `content`. Those that cannot be read are left out. */
	read(place: MessageIdData, content: Content, visit: (message: PulsarMessage) => void): void {
		const { metadata, isWhole } = content;
		const id = { ...toMessageId(place), batchIndex: -1 };
		if (!isWhole) {
			this.#log(`Message ${showId(id)} is left out because its checksum is wrong`);
			return;
		}
		if (metadata.encryptionKeys) {
			this.#log(`Message ${showId(id)} is left out because it is encrypted`);
			return;
		}
		try {
			const payload = this.#joined(id, content);
			if (payload) this.#split(id, content, unpacked(payload, metadata), visit);
		} catch (error) {
			this.#log(`Message ${showId(id)} is left out: ${(error as Error).message}`);
		}
	}

	/** All bytes of a message; none if more of them have to come. */
	#joined(id: MessageId, { metadata, payload }: Content): Uint8Array | undefined {
		const { chunks = 1, chunk = 0, uuid = "", messagesInBatch } = metadata;
		if (chunks <= 1 || messagesInBatch !== undefined) return payload;
		if (chunk === 0) this.#chunks.set(uuid, { parts: [], count: chunks });
		const found = this.#chunks.get(uuid);
		if (!found || found.parts.length !== chunk) {
			this.#chunks.delete(uuid);
			this.#log(`Part ${chunk} of a message at ${showId(id)} is left out because the parts before it are not known`);
			return undefined;
		}
		found.parts.push(payload.slice());
		if (found.parts.length < found.count) return undefined;
		this.#chunks.delete(uuid);
		const whole = new Uint8Array(found.parts.reduce((size, { length }) => size + length, 0));
		let at = 0;
		for (const part of found.parts) {
			whole.set(part, at);
			at += part.length;
		}
		return whole;
	}

	#split(id: MessageId, { metadata, index = -1 }: Content, payload: Uint8Array, visit: (message: PulsarMessage) => void): void {
		const { messagesInBatch: count, publishTime = 0 } = metadata;
		if (count === undefined) {
			visit({ id, payload, key: metadata.key, properties: propertiesOf(metadata), publishTime, eventTime: metadata.eventTime ?? 0, index });
			return;
		}
		const input = new BigEndianReader(payload);
		for (let i = 0; i < count; i++) {
			const own = readSingleMetadata(input);
			visit({
				id: { ...id, batchIndex: i },
				payload: input.take(own.payloadSize ?? 0),
				key: own.key,
				properties: propertiesOf(own),
				publishTime,
				eventTime: own.eventTime ?? 0,
				index: index < 0 ? index : index - count + i + 1,
			});
		}
	}
}
