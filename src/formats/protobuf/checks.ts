import type { ByteString } from "../../common/bstr.ts";
import type { ProtoEnum, ProtoField, ProtoFile, ProtoMessage } from "./descriptors.ts";
import { type EnumNode, type FieldNode, type FileNode, type MessageNode, maxFieldNumber } from "./syntax.ts";
import { nowhere, type Place, SchemaProblem } from "./tokenizer.ts";

/** What a schema must keep to once all of its names and options are known. */

export interface Nodes {
	readonly file: FileNode;
	readonly fields: ReadonlyMap<ProtoField, FieldNode>;
	readonly messages: ReadonlyMap<ProtoMessage, MessageNode>;
	readonly enums: ReadonlyMap<ProtoEnum, EnumNode>;
}

const maxInt32 = 2147483647;

const fail = (message: string, place: Place = nowhere): never => {
	throw new SchemaProblem(place, message);
};

const isLite = ({ options }: ProtoFile): boolean => options.values.get("optimize_for") === "LITE_RUNTIME";

export function checkFile(file: ProtoFile, nodes: Nodes, imports: readonly ProtoFile[]): void {
	const isEdition = file.syntax === "editions";
	if (file.features.field_presence === "LEGACY_REQUIRED") {
		fail("Required presence can't be specified by default.", nodes.file.syntaxAt);
	}
	if (!isLite(file)) {
		for (const [i, imported] of imports.entries()) {
			if (!isLite(imported)) continue;
			fail(
				`Files that do not use optimize_for = LITE_RUNTIME cannot import files which do use this option.  This file is not lite, but it imports "${imported.path}" which is.`,
				nodes.file.imports[i]!.at,
			);
		}
	}
	if (file.syntax === "proto3") {
		for (const field of file.extensions) checkProto3Field(field, nodes);
		for (const message of file.messages) checkProto3Message(message, nodes);
	}
	const checkFields = (fields: readonly ProtoField[]): void => {
		for (const field of fields) {
			const node = nodes.fields.get(field)!;
			if (isEdition) checkFeatures(field, node);
			checkField(field, node);
		}
	};
	const checkMessage = (message: ProtoMessage): void => {
		checkJsonNames(message, nodes);
		checkExtensionRanges(message);
		for (const one of message.enums) checkEnum(one, nodes);
		checkFields(message.fields);
		for (const inner of message.messages) checkMessage(inner);
		checkFields(message.extensions);
	};
	for (const message of file.messages) checkMessage(message);
	for (const one of file.enums) checkEnum(one, nodes);
	checkFields(file.extensions);
	if (isLite(file) && ["cc_generic_services", "java_generic_services"].some((name) => file.options.isTrue(name))) {
		const [service] = nodes.file.services;
		const problem =
			"Files with optimize_for = LITE_RUNTIME cannot define services unless you set both options cc_generic_services and java_generic_services to false.";
		if (service) fail(problem, service.nameAt);
	}
}

function checkProto3Message(message: ProtoMessage, nodes: Nodes): void {
	for (const inner of message.messages) checkProto3Message(inner, nodes);
	for (const field of [...message.fields, ...message.extensions]) checkProto3Field(field, nodes);
	const [range] = message.extensionRanges;
	if (range) fail("Extension ranges are not allowed in proto3.", range.at);
	if (message.options.isTrue("message_set_wire_format")) {
		fail("MessageSet is not supported in proto3.", nodes.messages.get(message)!.nameAt);
	}
}

/** The messages whose extensions are options. */
const extendable: ReadonlySet<string> = new Set(
	["File", "Message", "Field", "Enum", "EnumValue", "Service", "Method", "Oneof", "ExtensionRange"].flatMap((what) => [
		`google.protobuf.${what}Options`,
		`proto2.${what}Options`,
	]),
);

function checkProto3Field(field: ProtoField, { fields }: Nodes): void {
	const node = fields.get(field)!;
	if (field.isExtension && !extendable.has(field.owner!.fullName)) {
		fail("Extensions in proto3 are only allowed for defining options.", node.extendeeAt);
	}
	if (field.label === "required") fail("Required fields are not allowed in proto3.", node.typeAt);
	if (field.hasDefault) fail("Explicit default values are not allowed in proto3.", node.defaultAt);
	if (field.enum && field.enum.file.syntax !== "proto3") {
		const owner = field.owner!.fullName;
		fail(`Enum type "${field.enum.fullName}" is not a proto3 enum, but is used in "${owner}" which is a proto3 message type.`, node.typeAt);
	}
	if (field.kind === "group") fail("Groups are not supported in proto3 syntax.", node.typeAt);
}

function checkFeatures(field: ProtoField, node: FieldNode): void {
	const { options, features, isExtension } = field;
	const chosen = options.features;
	const presence = chosen.get("field_presence");
	const isMessage = field.kind === "message" || field.kind === "group";
	const hasText = field.kind === "string" || (field.isMap && field.message!.fields.some(({ kind }) => kind === "string"));
	const isImplicit = features.field_presence === "IMPLICIT";
	const refuse = (problem: string): never => fail(problem, node.nameAt);
	if (options.values.has("packed")) {
		refuse("Field option packed is not allowed under editions.  Use the repeated_field_encoding feature to control this behavior.");
	}
	if (field.hasDefault && isImplicit) refuse("Implicit presence fields can't specify defaults.");
	if (field.enum && field.enum.features.enum_type !== "OPEN" && isImplicit) {
		refuse("Implicit presence enum fields must always be open.");
	}
	if (isExtension && features.field_presence === "LEGACY_REQUIRED") refuse("Extensions can't be required.");
	if (field.owner!.isMapEntry) return;
	if (presence) {
		if (field.isInOneof) refuse("Oneof fields can't specify field presence.");
		if (field.isRepeated) refuse("Repeated fields can't specify field presence.");
		if (isExtension && presence !== "LEGACY_REQUIRED") refuse("Extensions can't specify field presence.");
		if (isMessage && presence === "IMPLICIT") refuse("Message fields can't specify implicit presence.");
	}
	if (!field.isRepeated && chosen.has("repeated_field_encoding")) {
		refuse("Only repeated fields can specify repeated field encoding.");
	}
	if (!hasText && chosen.has("utf8_validation")) refuse("Only string fields can specify utf8 validation.");
	if (!field.isPackable && chosen.get("repeated_field_encoding") === "PACKED") {
		refuse("Only repeated primitive fields can specify PACKED repeated field encoding.");
	}
	if ((!isMessage || field.isMap) && chosen.has("message_encoding")) refuse("Only message fields can specify message encoding.");
}

const wideIntegers: ReadonlySet<string> = new Set(["uint64", "int64", "sint64", "fixed64", "sfixed64"]);

function checkField(field: ProtoField, node: FieldNode): void {
	const { options, kind, owner, isExtension } = field;
	if ((options.isTrue("lazy") || options.isTrue("unverified_lazy")) && kind !== "message") {
		fail("[lazy = true] can only be specified for submessage fields.", node.typeAt);
	}
	if (options.isTrue("packed") && !field.isPackable) {
		fail("[packed = true] can only be specified for repeated primitive fields.", node.typeAt);
	}
	if (owner!.options.isTrue("message_set_wire_format")) {
		if (!isExtension) fail("MessageSets cannot have fields, only extensions.", node.nameAt);
		if (field.label !== "optional" || kind !== "message") fail("Extensions of MessageSets must be optional messages.", node.typeAt);
	}
	if (isLite(field.file) && !isLite(owner!.file)) {
		fail(
			"Extensions to non-lite types can only be declared in non-lite files.  Note that you cannot extend a non-lite type to contain a lite type, but the reverse is allowed.",
			node.extendeeAt,
		);
	}
	if (field.isMap) checkMap(field, node);
	const jsType = options.values.get("jstype") ?? "JS_NORMAL";
	if (jsType !== "JS_NORMAL" && !wideIntegers.has(kind)) {
		fail("jstype is only allowed on int64, uint64, sint64, fixed64 or sfixed64 fields.", node.typeAt);
	}
	if (isExtension && node.jsonName !== undefined && node.jsonName !== jsonName(field.name)) {
		fail("option json_name is not allowed on extension fields.", node.jsonNameAt);
	}
	if (node.jsonName?.includes("\0")) fail("json_name cannot have embedded null characters.", node.jsonNameAt);
}

function checkMap({ message }: ProtoField, { typeAt }: FieldNode): void {
	const [key, value] = message!.fields;
	if (key!.kind === "enum") fail("Key in map fields cannot be enum types.", typeAt);
	if (["float", "double", "message", "group", "bytes"].includes(key!.kind)) {
		fail("Key in map fields cannot be float/double, bytes or message types.", typeAt);
	}
	if (value!.enum && value!.enum.values[0]!.number !== 0) fail("Enum value in map must define 0 as the first value.", typeAt);
}

function checkExtensionRanges({ options, extensionRanges }: ProtoMessage): void {
	const max = options.isTrue("message_set_wire_format") ? maxInt32 : maxFieldNumber;
	if (extensionRanges.some(({ end }) => end > max + 1)) fail(`Extension numbers cannot be greater than ${max}.`);
}

const upper = (char: string): string => (char >= "a" && char <= "z" ? char.toUpperCase() : char);
const lower = (text: string): string => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** `my_field` gives `myField`. */
const jsonName = (name: ByteString): ByteString => name.replace(/_+([^_]?)/g, (_all, next: string) => upper(next));

function checkJsonNames(message: ProtoMessage, { messages }: Nodes): void {
	const isLegacy = message.options.isTrue("deprecated_legacy_json_field_conflicts");
	if (isLegacy && message.file.syntax !== "proto3") return;
	for (const withCustom of isLegacy ? [false] : [false, true]) {
		const seen = new Map<ByteString, { readonly name: ByteString; readonly isCustom: boolean }>();
		for (const { name, jsonName: custom, nameAt } of messages.get(message)!.fields) {
			const usual = jsonName(name);
			const isCustom = withCustom && custom !== undefined && custom !== usual;
			const json = isCustom ? custom : usual;
			if (isCustom && json.startsWith("[") && json.endsWith("]")) {
				fail(`The custom JSON name of field "${name}" ("${json}") is invalid: JSON names may not start with '[' and end with ']'.`, nameAt);
			}
			const other = seen.get(json);
			if (!other) {
				seen.set(json, { name, isCustom });
				continue;
			}
			if (withCustom && !isCustom && !other.isCustom) continue;
			if (message.features.json_format === "LEGACY_BEST_EFFORT" && !(isCustom && other.isCustom)) continue;
			const type = (custom: boolean): string => (custom ? "custom" : "default");
			fail(
				`The ${type(isCustom)} JSON name of field "${name}" ("${json}") conflicts with the ${type(other.isCustom)} JSON name of field "${other.name}".`,
				nameAt,
			);
		}
	}
}

/** The name of a value without that of its enum before it. */
function withoutPrefix(name: ByteString, prefix: ByteString): ByteString {
	let i = 0;
	let known = 0;
	for (; i < name.length && known < prefix.length; i++) {
		if (name[i] === "_") continue;
		if (lower(name[i]!) !== prefix[known++]) return name;
	}
	if (known < prefix.length) return name;
	while (name[i] === "_") i++;
	return i === name.length ? name : name.slice(i);
}

const pascalCase = (name: ByteString): ByteString => lower(name).replace(/(?:^|_+)([^_]?)/g, (_all, next: string) => upper(next));

function checkEnum(one: ProtoEnum, { enums }: Nodes): void {
	const { values, options, file, features } = one;
	const nodes = enums.get(one)!.values;
	const prefix = lower(one.name).replaceAll("_", "");
	const seen = new Map<ByteString, { readonly name: ByteString; readonly number: number }>();
	for (const [i, value] of values.entries()) {
		const short = pascalCase(withoutPrefix(value.name, prefix));
		const other = seen.get(short);
		if (!other) seen.set(short, value);
		else if (other.name !== value.name && other.number !== value.number) {
			if (options.isTrue("deprecated_legacy_json_field_conflicts") && file.syntax === "proto2") continue;
			fail(
				`Enum name ${value.name} has the same name as ${other.name} if you ignore case and strip out the enum name prefix (if any). (If you are using allow_alias, please assign the same numeric value to both enums.)`,
				nodes[i]!.nameAt,
			);
		}
	}
	if (features.enum_type === "OPEN" && values[0]!.number !== 0) {
		fail("The first enum value must be zero for open enums.", nodes[0]!.numberAt);
	}
	if (options.isTrue("allow_alias")) return;
	const used = new Map<number, ByteString>();
	for (const [i, { fullName, number }] of values.entries()) {
		const other = used.get(number);
		if (other === undefined) {
			used.set(number, fullName);
			continue;
		}
		const numbers = new Set(values.map((value) => value.number));
		let next = number + 1;
		while (numbers.has(next)) next++;
		const available = next < maxInt32 ? ` The next available enum value is ${next}.` : "";
		fail(
			`"${fullName}" uses the same enum value as "${other}". If this is intended, set 'option allow_alias = true;' to the enum definition.${available}`,
			nodes[i]!.numberAt,
		);
	}
}
