import type { Header } from "../../common/block.ts";
import type { ByteString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import type { FormatServices } from "../../common/format-services.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { schemaPath, schemaPlace, servicesOf } from "../format-schema.ts";
import type { SchemaRegistry } from "../schema-registry.ts";
import { protobufSchemaOf } from "../schemas-of-columns.ts";
import { FileBuilder } from "./builder.ts";
import type { ProtoFile, ProtoMessage } from "./descriptors.ts";
import { googleFiles } from "./google-files.ts";
import { parseFile } from "./parser.ts";
import type { Symbol } from "./symbols.ts";
import type { FileNode } from "./syntax.ts";
import { nowhere, SchemaProblem } from "./tokenizer.ts";

/** Finds the messages that settings name, in files and in schemas of a registry. */

const optionPath = "google/protobuf/descriptor.proto";

let optionFile: ProtoFile | undefined;
/** The file that says which options there are. */
function builtInOptions(): ProtoFile {
	optionFile ??= new FileBuilder(optionPath, parseFile(googleFiles[optionPath]!), [], new Map()).build(undefined);
	return optionFile;
}

/** Runs a step for a file, whose name errors have to say. */
function forFile<T>(path: ByteString, step: () => T): T {
	try {
		return step();
	} catch (error) {
		if (!(error instanceof SchemaProblem)) throw error;
		const { line, column } = error.place;
		throw new DbError(
			"CANNOT_PARSE_PROTOBUF_SCHEMA",
			`Cannot parse '${path}' file, found an error at line ${line}, column ${column}, ${error.message}`,
		);
	}
}

/** One file with all that it imports. */
class FileLoader {
	/** The text of each file that was read, or nothing if it is one of those that are always there. */
	readonly sources = new Map<ByteString, ByteString | undefined>();
	readonly #symbols = new Map<ByteString, Symbol>();
	readonly #files = new Map<ByteString, ProtoFile>();
	readonly #read: (path: ByteString) => ByteString | undefined;

	constructor(read: (path: ByteString) => ByteString | undefined) {
		this.#read = read;
	}

	#parse(path: ByteString): FileNode {
		if (path.split("/").some((part) => part === "" || part === "." || part === "..") || path.includes("\\")) {
			const reason = 'Backslashes, consecutive slashes, ".", or ".." are not allowed in the virtual path';
			throw new SchemaProblem(nowhere, reason);
		}
		const own = this.#read(path);
		this.sources.set(path, own);
		const text = own ?? (Object.hasOwn(googleFiles, path) ? googleFiles[path] : undefined);
		if (text === undefined) throw new SchemaProblem(nowhere, "File not found.");
		return parseFile(text);
	}

	/** `importers` are the files that led to this one. */
	load(path: ByteString, importers: readonly ByteString[] = []): ProtoFile {
		const known = this.#files.get(path);
		if (known) return known;
		const node = forFile(path, () => this.#parse(path));
		const start = importers.indexOf(path);
		if (start >= 0) {
			const at = node.imports.findLast((one) => one.path === (importers[start + 1] ?? path))?.at ?? nowhere;
			const circle = [...importers.slice(start), path].join(" -> ");
			forFile(path, () => {
				throw new SchemaProblem(at, `File recursively imports itself: ${circle}`);
			});
		}
		const imports = node.imports.map((one) => this.load(one.path, [...importers, path]));
		const options = path === optionPath && this.sources.get(path) === undefined ? undefined : builtInOptions;
		const file = forFile(path, () => new FileBuilder(path, node, imports, this.#symbols).build(options));
		this.#files.set(path, file);
		return file;
	}
}

interface Loaded {
	readonly file: ProtoFile;
	readonly sources: ReadonlyMap<ByteString, ByteString | undefined>;
}

const loaded = new WeakMap<FormatServices, Map<ByteString, Loaded>>();

/** Loads a file; what is known of it is used as long as none of the files behind it changes. */
function loadFile(path: ByteString, services: FormatServices): ProtoFile {
	const slash = path.startsWith("/") ? path.lastIndexOf("/") + 1 : 0;
	const folder = path.slice(0, slash);
	const read = (name: ByteString): ByteString | undefined => services.readSchema(folder + name);
	let files = loaded.get(services);
	if (!files) loaded.set(services, (files = new Map()));
	const known = files.get(path);
	if (known && [...known.sources].every(([name, text]) => read(name) === text)) return known.file;
	const loader = new FileLoader(read);
	const file = loader.load(path.slice(slash));
	files.set(path, { file, sources: loader.sources });
	return file;
}

/** The message that `schema` names, as in `file.proto:Message`. In lists it stands within a message `Envelope`. */
export function messageOfSchema(schema: ByteString, isInEnvelope: boolean, settings: FormatSettings): ProtoMessage {
	const services = servicesOf(settings);
	const { path, message: name } = schemaPlace(schema, "Protobuf", true, services);
	return findMessage(loadFile(path, services), path, name, isInEnvelope);
}

function findMessage(file: ProtoFile, path: ByteString, name: ByteString, isInEnvelope: boolean): ProtoMessage {
	const missing = (what: ByteString): never => {
		throw new DbError("BAD_ARGUMENTS", `Could not find a message named '${what}' in the schema file '${path}'`);
	};
	const among = (messages: readonly ProtoMessage[], what: ByteString): ProtoMessage | undefined =>
		messages.find((message) => message.name === what);
	if (isInEnvelope) {
		const envelope = among(file.messages, "Envelope") ?? missing("Envelope");
		return among(envelope.messages, name) ?? missing(name);
	}
	return among(file.messages, name) ?? file.message(name) ?? missing(name);
}

/** The message for the columns of a header: the one that the settings name, or one that is made for them. */
export function messageFor(header: Header, settings: FormatSettings, isInEnvelope: boolean): ProtoMessage {
	const { formatSchema, outputFormatSchema } = settings.schema;
	if (!settings.protobuf.usesOwnSchema || formatSchema !== "") return messageOfSchema(formatSchema, isInEnvelope, settings);
	if (outputFormatSchema !== "") {
		const services = servicesOf(settings);
		services.writeSchema(schemaPath(outputFormatSchema, "output_format_schema", services), protobufSchemaOf("Message", header));
		return messageOfSchema(`${outputFormatSchema}:Message`, isInEnvelope, settings);
	}
	// Nobody else sees this file, so that it need not be written. Its name is for errors.
	const path = `tmp${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(10)), (byte) => String.fromCharCode(97 + (byte % 26))).join("")}.proto`;
	const loader = new FileLoader((name) => (name === path ? protobufSchemaOf("Message", header) : undefined));
	return findMessage(loader.load(path), path, "Message", isInEnvelope);
}

/** Throws if a text is no schema; the names in it are not looked up. */
export function checkProtobufSchema(text: ByteString): void {
	try {
		parseFile(text, false);
	} catch (error) {
		if (!(error instanceof SchemaProblem)) throw error;
		const { line, column } = error.place;
		throw new DbError(
			"CANNOT_PARSE_PROTOBUF_SCHEMA",
			`Cannot parse schema, found an error at line ${line}, column ${column}, error: ${error.message}`,
		);
	}
}

/** Puts `map<…>` in place of the messages that stand for it in schemas that a compiler has written. */
export function collapseMapEntries(schema: ByteString): ByteString {
	if (!schema.includes("map_entry")) return schema;
	const part = (name: string, number: number): string => `(?:optional\\s+|required\\s+)?([\\w.]+)\\s+${name}\\s*=\\s*${number}\\s*;\\s*`;
	const entry = new RegExp(
		`message\\s+(\\w+)\\s*\\{\\s*option\\s+map_entry\\s*=\\s*true\\s*;\\s*${part("key", 1)}${part("value", 2)}\\}`,
		"g",
	);
	const entries = [...schema.matchAll(entry)];
	let text = schema.replace(entry, "");
	for (const [, name, key, value] of entries) {
		const field = new RegExp(`repeated\\s+(?:[\\w.]+\\.)?${name}\\s+(\\w+)\\s*=\\s*(\\d+)\\s*(?:\\[[^\\]]*\\])?\\s*;`, "g");
		text = text.replace(field, `map<${key}, ${value}> $1 = $2;`);
	}
	return text;
}

const invalid = (message: string): DbError => new DbError("INVALID_DATA", message);

const registered = new WeakMap<SchemaRegistry, Map<string, ProtoFile>>();

/** The file that a schema of a registry is. */
export function registeredFile(registry: SchemaRegistry, id: number, text: ByteString, collapsesMapEntries: boolean): ProtoFile {
	let files = registered.get(registry);
	if (!files) registered.set(registry, (files = new Map()));
	const key = `${id} ${collapsesMapEntries}`;
	let file = files.get(key);
	if (file) return file;
	let node: FileNode;
	try {
		node = parseFile(collapsesMapEntries ? collapseMapEntries(text) : text, false);
	} catch (error) {
		if (!(error instanceof SchemaProblem)) throw error;
		const { line, column } = error.place;
		throw invalid(`Failed to parse schema, line=${line}, column=${column}, message=${error.message}`);
	}
	try {
		// Schemas that import others cannot be used.
		if (node.imports.length === 0) file = new FileBuilder(String(id), node, [], new Map()).build(builtInOptions);
	} catch (error) {
		if (!(error instanceof SchemaProblem)) throw error;
	}
	if (!file || file.messages.length === 0) throw invalid("No message type in schema");
	files.set(key, file);
	return file;
}

/** Finds a message by its place among the others, and those of the messages around it. */
export function messageAt(file: ProtoFile, [first, ...rest]: readonly number[]): ProtoMessage {
	const count = file.messages.length;
	let message = file.messages[first!];
	if (!message) throw invalid(`Invalid message index=${first} message_type_count=${count}`);
	for (const index of rest) {
		const { messages, name }: ProtoMessage = message;
		message = messages[index];
		if (!message) throw invalid(`Invalid nested message index=${index} nested_type_count=${messages.length} descriptor=${name}`);
	}
	return message;
}
