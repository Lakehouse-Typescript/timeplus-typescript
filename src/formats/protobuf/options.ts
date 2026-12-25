import type { ByteString } from "../../common/bstr.ts";
import { type Features, Options, type Plain, ProtoField, type ProtoFile, type ProtoMessage } from "./descriptors.ts";
import type { Scope } from "./symbols.ts";
import type { OptionNode, OptionValue, Syntax } from "./syntax.ts";
import { nowhere, type Place, SchemaProblem } from "./tokenizer.ts";

/** Reads the options of a file and of what is in it, and works out which features hold where. */

const defaults: Readonly<Record<Syntax, Features>> = {
	proto2: {
		field_presence: "EXPLICIT",
		enum_type: "CLOSED",
		repeated_field_encoding: "EXPANDED",
		utf8_validation: "NONE",
		message_encoding: "LENGTH_PREFIXED",
		json_format: "LEGACY_BEST_EFFORT",
	},
	proto3: {
		field_presence: "IMPLICIT",
		enum_type: "OPEN",
		repeated_field_encoding: "PACKED",
		utf8_validation: "VERIFY",
		message_encoding: "LENGTH_PREFIXED",
		json_format: "ALLOW",
	},
	editions: {
		field_presence: "EXPLICIT",
		enum_type: "OPEN",
		repeated_field_encoding: "PACKED",
		utf8_validation: "VERIFY",
		message_encoding: "LENGTH_PREFIXED",
		json_format: "ALLOW",
	},
};

interface Bounds {
	readonly type: string;
	readonly min: bigint;
	readonly max: bigint;
}

const bounds: Readonly<Record<string, Bounds>> = {
	int32: { type: "int32", min: -(2n ** 31n), max: 2n ** 31n - 1n },
	int64: { type: "int64", min: -(2n ** 63n), max: 2n ** 63n - 1n },
	uint32: { type: "uint32", min: 0n, max: 2n ** 32n - 1n },
	uint64: { type: "uint64", min: 0n, max: 2n ** 64n - 1n },
};
const boundsOf: Readonly<Record<string, Bounds>> = {
	...bounds,
	sint32: bounds.int32!,
	sfixed32: bounds.int32!,
	sint64: bounds.int64!,
	sfixed64: bounds.int64!,
	fixed32: bounds.uint32!,
	fixed64: bounds.uint64!,
};

export class OptionReader {
	readonly #scope: Scope;
	/** Gives the file that says which options there are. */
	readonly #file: () => ProtoFile;

	constructor(scope: Scope, file: () => ProtoFile) {
		this.#scope = scope;
		this.#file = file;
	}

	/** Reads the options that are extensions, or those that are not. */
	read(type: string, from: ByteString, nodes: readonly OptionNode[], areExtensions: boolean, options = new Options()): void {
		for (const node of nodes) {
			if (node.names[0]!.isExtension !== areExtensions) continue;
			this.#readOne(this.#file().messages.find(({ name }) => name === type)!, from, node, options);
		}
	}

	#readOne(message: ProtoMessage, from: ByteString, { names, nameAt, value, valueAt }: OptionNode, options: Options): void {
		const fail = (text: string): never => {
			throw new SchemaProblem(nameAt, text);
		};
		if (names[0]!.text === "uninterpreted_option") fail('Option must not use reserved name "uninterpreted_option".');
		let owner = message;
		let shown = "";
		let path = "";
		let field!: ProtoField;
		for (const [i, { text, isExtension }] of names.entries()) {
			this.#scope.notFound = {};
			shown += `${i > 0 ? "." : ""}${isExtension ? `(${text})` : text}`;
			const found = isExtension ? this.#extension(text, from) : owner.fields.find(({ name }) => name === text);
			if (!found) {
				const { resolved } = this.#scope.notFound;
				if (resolved === undefined) {
					fail(`Option "${shown}" unknown. Ensure that your proto definition file imports the proto which defines the option.`);
				}
				fail(
					`Option "${shown}" is resolved to "(${resolved})", which is not defined. The innermost scope is searched first in name resolution. Consider using a leading '.'(i.e., "(.${shown.slice(1)}") to start from the outermost scope.`,
				);
			}
			field = found!;
			if (field.owner!.fullName !== owner.fullName) {
				fail(`Option field "${shown}" is not a field or extension of message "${owner.name}".`);
			}
			path += `${i > 0 ? "." : ""}${field.number}`;
			if (i === names.length - 1) break;
			if (!field.message) fail(`Option "${shown}" is an atomic type, not a message.`);
			if (field.isRepeated) {
				fail(`Option field "${shown}" is a repeated message. Repeated message options must be initialized using an aggregate value.`);
			}
			if (!options.aggregates.has(path)) options.paths.add(path);
			owner = field.message!;
		}
		if (!field.isRepeated) {
			// Fields within a message that is there as a whole count as set only if they are in it.
			if (options.paths.has(path) || options.aggregates.has(path)) fail(`Option "${shown}" was already set.`);
			options.paths.add(path);
		}
		const plain = plainOf(field, value, valueAt);
		if (field.message) {
			options.aggregates.add(path);
			if (shown === "features") {
				for (const [name, text] of pairsOf(value)) {
					options.features.set(name, text);
					options.paths.add(`${path}.${field.message.fields.find((one) => one.name === name)?.number}`);
				}
			}
		} else if (names.length === 2 && names[0]!.text === "features") options.features.set(field.name, String(plain));
		else if (names.length === 1) options.values.set(field.name, plain);
	}

	#extension(name: ByteString, from: ByteString): ProtoField | undefined {
		const symbol = this.#scope.find(name, from);
		return symbol?.kind === "field" ? symbol.field : undefined;
	}
}

/** Gives everything in a file its features: those of what is around it, and what it chooses itself. */
export function resolveFeatures(file: ProtoFile, places: ReadonlyMap<unknown, Place>): void {
	const isEdition = file.syntax === "editions";
	const resolve = (owner: { features: Features; readonly options: Options }, around: Features): Features => {
		const { features } = owner.options;
		const chosen: Record<string, string> = Object.fromEntries(features);
		const fail = (text: string): never => {
			throw new SchemaProblem(places.get(owner) ?? nowhere, text);
		};
		if (!isEdition) {
			if (features.size > 0) fail("Features are only valid under editions.");
			if (owner instanceof ProtoField) addLegacyFeatures(owner, chosen);
		}
		for (const [name, value] of Object.entries(chosen)) {
			if (value.endsWith("_UNKNOWN")) fail(`Feature field \`${name}\` must resolve to a known value, found ${value}`);
		}
		owner.features = { ...around, ...chosen };
		return owner.features;
	};
	const fields: ProtoField[] = [...file.extensions];
	const inside = resolve(file, defaults[file.syntax]);
	const visit = (message: ProtoMessage, around: Features): void => {
		const features = resolve(message, around);
		for (const one of message.enums) for (const owner of [one, ...one.values]) resolve(owner, features);
		for (const field of [...message.fields, ...message.extensions]) resolve(field, features);
		for (const inner of message.messages) visit(inner, features);
		fields.push(...message.fields, ...message.extensions);
	};
	for (const message of file.messages) visit(message, inside);
	for (const one of file.enums) for (const owner of [one, ...one.values]) resolve(owner, inside);
	for (const field of file.extensions) resolve(field, inside);
	for (const field of fields) {
		if (field.features.field_presence === "LEGACY_REQUIRED" && field.label === "optional") field.label = "required";
		if (field.kind === "message" && field.features.message_encoding === "DELIMITED") field.kind = "group";
	}
}

/** What the words of the older syntaxes choose. */
function addLegacyFeatures({ label, kind, options, file }: ProtoField, chosen: Record<string, string>): void {
	if (label === "required") chosen.field_presence = "LEGACY_REQUIRED";
	if (kind === "group") chosen.message_encoding = "DELIMITED";
	if (options.isTrue("packed")) chosen.repeated_field_encoding = "PACKED";
	else if (file.syntax === "proto3" && options.values.has("packed")) chosen.repeated_field_encoding = "EXPANDED";
}

/** The parts `name: WORD` of a message that is written as text. */
function* pairsOf(value: OptionValue): Generator<readonly [name: string, value: string]> {
	if (value.kind !== "aggregate") return;
	for (const [, name, word] of value.text.matchAll(/(\w+) : (\w+)/g)) yield [name!, word!];
}

function plainOf(field: ProtoField, value: OptionValue, place: Place): Plain {
	const { kind, fullName, name } = field;
	const fail = (text: string): never => {
		throw new SchemaProblem(place, text);
	};
	const limits = boundsOf[kind];
	if (limits) {
		const { type, min, max } = limits;
		const isNegative = value.kind === "integer" && value.integer < 0n;
		if (value.kind !== "integer" || (isNegative && min === 0n)) {
			return fail(`Value must be integer, from ${min} to ${max}, for ${type} option "${fullName}".`);
		}
		const { integer } = value;
		return integer < min || integer > max ? fail(`Value out of range, ${min} to ${max}, for ${type} option "${fullName}".`) : integer;
	}
	switch (kind) {
		case "float":
		case "double":
			if (value.kind === "float") return value.float;
			return value.kind === "integer" ? Number(value.integer) : fail(`Value must be number for ${kind} option "${fullName}".`);
		case "bool":
			if (value.kind !== "identifier") return fail(`Value must be identifier for boolean option "${fullName}".`);
			if (value.text !== "true" && value.text !== "false") {
				return fail(`Value must be "true" or "false" for boolean option "${fullName}".`);
			}
			return value.text === "true";
		case "enum": {
			if (value.kind !== "identifier") return fail(`Value must be identifier for enum-valued option "${fullName}".`);
			const { text } = value;
			const type = field.enum!;
			if (type.values.some((one) => one.name === text)) return text;
			const problem = `Enum type "${type.fullName}" has no value named "${text}" for option "${fullName}".`;
			const isSibling = type.parent?.enums.some(({ values }) => values.some((one) => one.name === text));
			return fail(isSibling ? `${problem} This appears to be a value from a sibling type.` : problem);
		}
		case "string":
		case "bytes":
			return value.kind === "string" ? value.text : fail(`Value must be quoted string for string option "${fullName}".`);
		default: {
			if (value.kind === "aggregate") return value.text;
			const syntaxes = `To set the entire message, use syntax like "${name} = { <proto text format> }". To set fields within it, use syntax like "${name}.foo = value".`;
			return fail(`Option "${fullName}" is a message. ${syntaxes}`);
		}
	}
}
