import type { ByteReader } from "../../common/bytes.ts";
import { crc32c } from "../../common/hash/crc.ts";
import { type BigEndianReader, BigEndianWriter } from "../big-endian.ts";

/** Commands of Pulsar: messages of Protocol Buffers, which are described here by the numbers and types of their fields. */

/** `number` is exact up to 2^53, `long` is for numbers that use all 64 bits. */
interface Kinds {
	readonly number: number;
	readonly long: bigint;
	readonly bool: boolean;
	readonly text: string;
	readonly bytes: Uint8Array;
}
type Kind = keyof Kinds | Shape;
type Field = readonly [number: number, kind: Kind, many?: "many"];
interface Shape {
	readonly [name: string]: Field;
}

type ValueOf<K extends Kind> = K extends keyof Kinds ? Kinds[K] : K extends Shape ? Message<K> : never;
export type Message<S extends Shape> = {
	-readonly [Name in keyof S]?: (S[Name] extends readonly [number, Kind, "many"] ? ValueOf<S[Name][1]>[] : ValueOf<S[Name][1]>) | undefined;
};

const property = { key: [1, "text"], value: [2, "text"] } as const satisfies Shape;

const messageId = {
	ledger: [1, "long"],
	entry: [2, "long"],
	partition: [3, "number"],
	batchIndex: [4, "number"],
	batchSize: [6, "number"],
} as const satisfies Shape;

const error = { requestId: [1, "number"], error: [2, "number"], message: [3, "text"] } as const satisfies Shape;
const features = { authRefresh: [1, "bool"], brokerEntryMetadata: [2, "bool"] } as const satisfies Shape;
const authData = { method: [1, "text"], data: [2, "bytes"] } as const satisfies Shape;

/** The number of a command is its type and the number of the field that has it. */
const commands = {
	connect: [
		2,
		{
			clientVersion: [1, "text"],
			authData: [3, "bytes"],
			protocolVersion: [4, "number"],
			authMethod: [5, "text"],
			proxyToBroker: [6, "text"],
			features: [10, features],
		},
	],
	connected: [3, { serverVersion: [1, "text"], protocolVersion: [2, "number"], maxMessageSize: [3, "number"] }],
	subscribe: [
		4,
		{
			topic: [1, "text"],
			subscription: [2, "text"],
			type: [3, "number"],
			consumerId: [4, "number"],
			requestId: [5, "number"],
			consumerName: [6, "text"],
			priority: [7, "number"],
			durable: [8, "bool"],
			start: [9, messageId],
			readCompacted: [11, "bool"],
			initialPosition: [13, "number"],
			replicatesState: [14, "bool"],
		},
	],
	producer: [
		5,
		{
			topic: [1, "text"],
			producerId: [2, "number"],
			requestId: [3, "number"],
			name: [4, "text"],
			encrypted: [5, "bool"],
			epoch: [8, "number"],
			hasOwnName: [9, "bool"],
			accessMode: [10, "number"],
			topicEpoch: [11, "number"],
		},
	],
	send: [6, { producerId: [1, "number"], sequenceId: [2, "number"], messages: [3, "number"] }],
	sendReceipt: [7, { producerId: [1, "number"], sequenceId: [2, "number"], id: [3, messageId] }],
	sendError: [8, { producerId: [1, "number"], sequenceId: [2, "number"], error: [3, "number"], message: [4, "text"] }],
	message: [9, { consumerId: [1, "number"], id: [2, messageId] }],
	ack: [10, { consumerId: [1, "number"], type: [2, "number"], ids: [3, messageId, "many"] }],
	flow: [11, { consumerId: [1, "number"], permits: [2, "number"] }],
	success: [13, { requestId: [1, "number"] }],
	error: [14, error],
	closeProducer: [15, { producerId: [1, "number"], requestId: [2, "number"] }],
	closeConsumer: [16, { consumerId: [1, "number"], requestId: [2, "number"] }],
	producerSuccess: [
		17,
		{ requestId: [1, "number"], name: [2, "text"], lastSequenceId: [3, "number"], topicEpoch: [5, "number"], isReady: [6, "bool"] },
	],
	ping: [18, {}],
	pong: [19, {}],
	partitions: [21, { topic: [1, "text"], requestId: [2, "number"] }],
	partitionsAnswer: [
		22,
		{ partitions: [1, "number"], requestId: [2, "number"], response: [3, "number"], error: [4, "number"], message: [5, "text"] },
	],
	lookup: [23, { topic: [1, "text"], requestId: [2, "number"], authoritative: [3, "bool"] }],
	lookupAnswer: [
		24,
		{
			url: [1, "text"],
			tlsUrl: [2, "text"],
			response: [3, "number"],
			requestId: [4, "number"],
			authoritative: [5, "bool"],
			error: [6, "number"],
			message: [7, "text"],
			usesProxy: [8, "bool"],
		},
	],
	endOfTopic: [27, { consumerId: [1, "number"] }],
	seek: [28, { consumerId: [1, "number"], requestId: [2, "number"], id: [3, messageId], publishTime: [4, "number"] }],
	lastMessageId: [29, { consumerId: [1, "number"], requestId: [2, "number"] }],
	lastMessageIdAnswer: [30, { id: [1, messageId], requestId: [2, "number"], deletedUpTo: [3, messageId] }],
	authChallenge: [36, { challenge: [2, authData], protocolVersion: [3, "number"] }],
	authResponse: [37, { clientVersion: [1, "text"], response: [2, authData], protocolVersion: [3, "number"] }],
} as const satisfies Readonly<Record<string, readonly [number, Shape]>>;

type Commands = typeof commands;
export type CommandName = keyof Commands;
export type CommandBody<Name extends CommandName> = Message<Commands[Name][1]>;
/** A command that has come. */
export type Command = { [Name in CommandName]: { readonly name: Name; readonly body: CommandBody<Name> } }[CommandName];

const messageMetadata = {
	producerName: [1, "text"],
	sequenceId: [2, "number"],
	publishTime: [3, "number"],
	properties: [4, property, "many"],
	key: [6, "text"],
	compression: [8, "number"],
	uncompressedSize: [9, "number"],
	messagesInBatch: [11, "number"],
	eventTime: [12, "number"],
	encryptionKeys: [13, {}, "many"],
	uuid: [26, "text"],
	chunks: [27, "number"],
	chunkedSize: [28, "number"],
	chunk: [29, "number"],
} as const satisfies Shape;

const singleMetadata = {
	properties: [1, property, "many"],
	key: [2, "text"],
	payloadSize: [3, "number"],
	eventTime: [5, "number"],
	sequenceId: [8, "number"],
} as const satisfies Shape;

const brokerMetadata = { index: [2, "number"] } as const satisfies Shape;

export type MessageIdData = Message<typeof messageId>;
export type MessageMetadata = Message<typeof messageMetadata>;
export type SingleMetadata = Message<typeof singleMetadata>;

const wire = { varint: 0, fixed64: 1, bytes: 2, fixed32: 5 } as const;

/** Which field has a number. */
const byNumber = new WeakMap<Shape, readonly (readonly [name: string, field: Field] | undefined)[]>();

function fieldsOf(shape: Shape): readonly (readonly [string, Field] | undefined)[] {
	let fields = byNumber.get(shape);
	if (!fields) {
		const found: (readonly [string, Field])[] = [];
		for (const [name, field] of Object.entries(shape)) found[field[0]] = [name, field];
		fields = found;
		byNumber.set(shape, fields);
	}
	return fields;
}

function writeValue(output: BigEndianWriter, number: number, kind: Kind, value: unknown): void {
	if (kind === "number" || kind === "long" || kind === "bool") {
		output.varUInt(number * 8 + wire.varint);
		if (typeof value === "bigint") output.varUInt(value);
		else output.varUInt(Number(value) < 0 ? BigInt(value as number) : Number(value));
		return;
	}
	output.varUInt(number * 8 + wire.bytes);
	if (kind === "text") {
		output.string(value as string);
		return;
	}
	const bytes = kind === "bytes" ? (value as Uint8Array) : encode(kind, value as Message<Shape>);
	output.varUInt(bytes.length);
	output.append(bytes);
}

function write(output: BigEndianWriter, shape: Shape, message: Message<Shape>): void {
	for (const name in shape) {
		const value: unknown = message[name];
		if (value === undefined) continue;
		const [number, kind, many] = shape[name]!;
		if (many) for (const one of value as unknown[]) writeValue(output, number, kind, one);
		else writeValue(output, number, kind, value);
	}
}

function encode(shape: Shape, message: Message<Shape>): Uint8Array {
	const output = new BigEndianWriter(64);
	write(output, shape, message);
	return output.view();
}

/** A number of 64 bits with a sign. */
function readNumber(input: ByteReader): number {
	const { bytes } = input;
	const first = bytes[input.position]!;
	if (first < 128) {
		input.position++;
		return first;
	}
	let low = 0;
	let high = 0;
	for (let shift = 0; shift < 70; shift += 7) {
		const byte = input.u8();
		if (shift < 28) low |= (byte & 127) << shift;
		else if (shift === 28) {
			low |= (byte & 15) << 28;
			high = (byte & 127) >> 4;
		} else high |= (byte & 127) << (shift - 32);
		if (byte < 128) break;
	}
	return high * 2 ** 32 + (low >>> 0);
}

function readValue(input: ByteReader, kind: Kind): unknown {
	switch (kind) {
		case "number":
			return readNumber(input);
		case "long":
			return BigInt.asIntN(64, input.varUInt64());
		case "bool":
			return readNumber(input) !== 0;
		case "text":
			return input.string();
		case "bytes":
			return input.take(input.varUInt());
		default:
			return read(input, kind, input.varUInt());
	}
}

function skip(input: ByteReader, type: number): void {
	if (type === wire.varint) input.varUInt64();
	else if (type === wire.fixed64) input.take(8);
	else if (type === wire.fixed32) input.take(4);
	else input.take(input.varUInt());
}

function read<S extends Shape>(input: ByteReader, shape: S, size: number): Message<S> {
	const end = input.position + size;
	const fields = fieldsOf(shape);
	const message: Record<string, unknown> = {};
	while (input.position < end) {
		const tag = input.varUInt();
		const found = fields[tag >>> 3];
		if (!found) {
			skip(input, tag & 7);
			continue;
		}
		const [name, [, kind, many]] = found;
		const value = readValue(input, kind);
		if (!many) message[name] = value;
		else {
			message[name] ??= [];
			(message[name] as unknown[]).push(value);
		}
	}
	return message as Message<S>;
}

const nameOf: readonly (CommandName | undefined)[] = Object.entries(commands).reduce<CommandName[]>((names, [name, [number]]) => {
	names[number] = name as CommandName;
	return names;
}, []);

function writeCommand<Name extends CommandName>(output: BigEndianWriter, name: Name, body: CommandBody<Name>): void {
	const [number, shape] = commands[name];
	const bytes = encode(shape, body as Message<Shape>);
	const command = new BigEndianWriter(bytes.length + 16);
	command.varUInt(8);
	command.varUInt(number);
	command.varUInt(number * 8 + wire.bytes);
	command.varUInt(bytes.length);
	command.append(bytes);
	output.int32(command.length);
	output.append(command.view());
}

/** A command that is a frame of its own. */
export function commandFrame<Name extends CommandName>(name: Name, body: CommandBody<Name>): Uint8Array {
	const output = new BigEndianWriter(64);
	output.int32(0);
	writeCommand(output, name, body);
	output.setInt32(0, output.length - 4);
	return output.view();
}

const checksumMagic = 0x0e01;
const brokerMetadataMagic = 0x0e02;

/** A message, or a batch of them, for a broker. */
export function sendFrame(command: CommandBody<"send">, metadata: MessageMetadata, payload: Uint8Array): Uint8Array {
	const output = new BigEndianWriter(payload.length + 256);
	output.int32(0);
	writeCommand(output, "send", command);
	output.i16(checksumMagic);
	const place = output.length;
	output.int32(0);
	const bytes = encode(messageMetadata, metadata);
	output.int32(bytes.length);
	output.append(bytes);
	output.append(payload);
	output.setInt32(place, crc32c(output.bytes, place + 4, output.length));
	output.setInt32(0, output.length - 4);
	return output.view();
}

/** Puts a message at the end of the payload of a batch. */
export function addToBatch(output: BigEndianWriter, metadata: SingleMetadata, payload: Uint8Array): void {
	const place = output.length;
	output.int32(0);
	write(output, singleMetadata, metadata);
	output.setInt32(place, output.length - place - 4);
	output.append(payload);
}

/** Reads the command of a frame; none if this client has no use for it. What follows in `input` is the content of messages. */
export function readCommand(input: BigEndianReader): Command | undefined {
	const size = input.int32();
	const end = input.position + size;
	let command: Command | undefined;
	while (input.position < end) {
		const tag = input.varUInt();
		const name = nameOf[tag >>> 3];
		if (name && (tag & 7) === wire.bytes) {
			command = { name, body: read(input, commands[name][1], input.varUInt()) } as Command;
		} else skip(input, tag & 7);
	}
	return command;
}

export interface Content {
	/** The place of the last message in the topic, if the broker counts them. */
	readonly index: number | undefined;
	/** False if the bytes are not those that were sent. */
	readonly isWhole: boolean;
	readonly metadata: MessageMetadata;
	readonly payload: Uint8Array;
}

/** Reads what comes after the command of a message. */
export function readContent(input: BigEndianReader): Content {
	const { bytes, end } = input;
	const magic = (): number => (bytes[input.position]! << 8) | bytes[input.position + 1]!;
	let index: number | undefined;
	if (magic() === brokerMetadataMagic) {
		input.position += 2;
		index = read(input, brokerMetadata, input.int32()).index;
	}
	let isWhole = true;
	if (magic() === checksumMagic) {
		input.position += 2;
		const checksum = input.int32();
		isWhole = (crc32c(bytes, input.position, end) | 0) === checksum;
	}
	const metadata = isWhole ? read(input, messageMetadata, input.int32()) : {};
	return { index, isWhole, metadata, payload: isWhole ? bytes.subarray(input.position, end) : new Uint8Array() };
}

/** Reads the head of the next message of a batch. */
export function readSingleMetadata(input: BigEndianReader): SingleMetadata {
	return read(input, singleMetadata, input.int32());
}
