import type { ByteString } from "../../common/bstr.ts";
import { checkFile } from "./checks.ts";
import { EnumValue, type Plain, ProtoEnum, ProtoField, ProtoFile, ProtoMessage } from "./descriptors.ts";
import { OptionReader, resolveFeatures } from "./options.ts";
import { Scope, type Symbol } from "./symbols.ts";
import {
	type EnumNode,
	type FieldKind,
	type FieldNode,
	type FileNode,
	type MessageNode,
	maxFieldNumber,
	type OptionNode,
	type RangeNode,
	type ServiceNode,
} from "./syntax.ts";
import { nowhere, type Place, SchemaProblem } from "./tokenizer.ts";

/** Makes the descriptors of a file, and looks up the names in it. */

function fail(message: string, place: Place = nowhere): never {
	throw new SchemaProblem(place, message);
}

const maxDepth = 32;

const overlaps = (a: RangeNode, b: RangeNode): boolean => a.end > b.start && b.end > a.start;

/** The value of a default that is written as text. */
function defaultOf(kind: FieldKind, text: ByteString | undefined): Plain {
	switch (kind) {
		case "bool":
			return text === "true";
		case "float":
			return Math.fround(Number(text ?? 0));
		case "double":
			return Number(text ?? 0);
		case "string":
		case "bytes":
		case "message":
		case "group":
		case "enum":
			return text ?? "";
		default:
			return BigInt(text ?? 0);
	}
}

/** Something with options, which are read once all names are known. */
interface Optional {
	readonly type: string;
	/** Names in the options are looked up from here. */
	readonly scope: ByteString;
	readonly nodes: readonly OptionNode[];
	readonly owner: ProtoMessage | ProtoField | ProtoEnum | ProtoFile | EnumValue | undefined;
}

export class FileBuilder {
	readonly #node: FileNode;
	readonly #file: ProtoFile;
	readonly #scope: Scope;
	readonly #imports: readonly ProtoFile[];
	readonly #optional: Optional[] = [];
	readonly #fields = new Map<ProtoField, FieldNode>();
	readonly #messages = new Map<ProtoMessage, MessageNode>();
	readonly #enums = new Map<ProtoEnum, EnumNode>();
	/** The numbers in use, by message. */
	readonly #numbers = new Map<ProtoMessage, Map<number, ProtoField>>();
	#depth = maxDepth;

	constructor(path: ByteString, node: FileNode, imports: readonly ProtoFile[], symbols: Map<ByteString, Symbol>) {
		this.#node = node;
		this.#file = new ProtoFile(path, node.package, node.syntax);
		this.#file.publicImports.push(...imports.filter((_file, i) => node.imports[i]!.isPublic));
		this.#imports = imports;
		this.#scope = new Scope(symbols, this.#file, imports);
	}

	/** `optionFile` gives the file that says which options there are; without it they are not looked at. */
	build(optionFile: (() => ProtoFile) | undefined): ProtoFile {
		const node = this.#node;
		const file = this.#file;
		this.#addPackage();
		this.#checkImports();
		for (const message of node.messages) file.messages.push(this.#message(message, undefined));
		for (const one of node.enums) file.enums.push(this.#enum(one, undefined));
		for (const service of node.services) this.#service(service);
		for (const field of node.extensions) file.extensions.push(this.#field(field, undefined));
		this.#optional.push({ type: "FileOptions", scope: `${file.package}.dummy`, nodes: node.options, owner: file });
		this.#link();
		if (!optionFile) {
			resolveFeatures(file, this.#places());
			return file;
		}
		const reader = new OptionReader(this.#scope, optionFile);
		for (const areExtensions of [false, true]) {
			for (const { type, scope, nodes, owner } of this.#optional) reader.read(type, scope, nodes, areExtensions, owner?.options);
			if (!areExtensions) resolveFeatures(file, this.#places());
		}
		const nodes = { file: node, fields: this.#fields, messages: this.#messages, enums: this.#enums };
		checkFile(file, nodes, this.#imports);
		return file;
	}

	/** Where errors about the features of things point to. */
	#places(): ReadonlyMap<unknown, Place> {
		const nodes = [...this.#fields, ...this.#messages, ...this.#enums];
		return new Map<unknown, Place>([[this.#file, this.#node.syntaxAt], ...nodes.map(([owner, { nameAt }]) => [owner, nameAt] as const)]);
	}

	#addPackage(): void {
		const { package: name, packageAt } = this.#node;
		if (name === "") return;
		if (name.length > 511) fail("Package name is too long", packageAt);
		if (name.split(".").length > 101) fail("Exceeds Maximum Package Depth", packageAt);
		const file = this.#file;
		for (let part = name; part !== ""; part = part.slice(0, Math.max(0, part.lastIndexOf(".")))) {
			const known = this.#scope.add(part, { kind: "package", file });
			if (known && known.kind !== "package") {
				fail(`"${part}" is already defined (as something other than a package) in file "${known.file.path}".`, packageAt);
			}
			if (known) return;
		}
	}

	#checkImports(): void {
		const { imports } = this.#node;
		const seen = new Set<ByteString>();
		for (const { path } of imports) {
			if (seen.has(path)) fail(`Import "${path}" was listed twice.`, placeOfImport(this.#node, path));
			seen.add(path);
		}
	}

	#add(name: ByteString, symbol: Symbol, place: Place): void {
		const known = this.#scope.add(name, symbol);
		if (!known) return;
		if (known.file !== this.#file) fail(`"${name}" is already defined in file "${known.file.path}".`, place);
		const point = name.lastIndexOf(".");
		fail(
			point < 0 ? `"${name}" is already defined.` : `"${name.slice(point + 1)}" is already defined in "${name.slice(0, point)}".`,
			place,
		);
	}

	#message(node: MessageNode, parent: ProtoMessage | undefined): ProtoMessage {
		const file = this.#file;
		const message = new ProtoMessage(file, parent, node.name, node.isMapEntry);
		const { fullName } = message;
		this.#messages.set(message, node);
		message.extensionRanges = node.extensionRanges;
		for (const { name, options } of node.oneofs) {
			this.#optional.push({ type: "OneofOptions", scope: `${fullName}.${name}`, nodes: options, owner: undefined });
			this.#add(`${fullName}.${name}`, { kind: "oneof", file }, nowhere);
		}
		for (const field of node.fields) message.fields.push(this.#field(field, message));
		for (const one of node.enums) message.enums.push(this.#enum(one, message));
		for (const { start, end, options, at } of node.extensionRanges) {
			if (start <= 0) fail("Extension numbers must be positive integers.", at);
			if (start >= end) fail("Extension range end number must be greater than start number.", at);
			this.#optional.push({ type: "ExtensionRangeOptions", scope: fullName, nodes: options, owner: undefined });
		}
		for (const field of node.extensions) message.extensions.push(this.#field(field, message));
		for (const { start, end, at } of node.reservedRanges) {
			if (start <= 0) fail("Reserved numbers must be positive integers.", at);
			if (start >= end) fail("Reserved range end number must be greater than start number.", at);
		}
		if (--this.#depth <= 0) fail("Reached maximum recursion limit for nested messages.");
		for (const inner of node.messages) message.messages.push(this.#message(inner, message));
		this.#depth++;
		this.#optional.push({ type: "MessageOptions", scope: fullName, nodes: node.options, owner: message });
		this.#add(fullName, { kind: "message", message, file }, node.nameAt);
		this.#checkNumbers(node);
		return message;
	}

	/** Fields must not have numbers or names that are set aside. */
	#checkNumbers({ fields, extensionRanges, reservedRanges, reservedNames, nameAt }: MessageNode): void {
		checkRanges(reservedRanges, overlaps, 1);
		const names = new Set<ByteString>();
		for (const name of reservedNames) {
			if (names.has(name)) fail(`Field name "${name}" is reserved multiple times.`, nameAt);
			names.add(name);
		}
		const isIn = (number: number, { start, end }: RangeNode): boolean => start <= number && number < end;
		for (const { name, number, nameAt: fieldAt } of fields) {
			const extensions = extensionRanges.find((range) => isIn(number, range));
			if (extensions) {
				fail(`Extension range ${extensions.start} to ${extensions.end - 1} includes field "${name}" (${number}).`, extensions.at);
			}
			const reserved = reservedRanges.find((range) => isIn(number, range));
			if (reserved) fail(`Field "${name}" uses reserved number ${number}.`, reserved.at);
			if (names.has(name)) fail(`Field name "${name}" is reserved.`, fieldAt);
		}
		for (const [i, range] of extensionRanges.entries()) {
			const text = `Extension range ${range.start} to ${range.end - 1} overlaps with`;
			const reserved = reservedRanges.find((other) => overlaps(range, other));
			if (reserved) fail(`${text} reserved range ${reserved.start} to ${reserved.end - 1}.`, range.at);
			const other = extensionRanges.slice(i + 1).find((next) => overlaps(range, next));
			if (other) {
				const second = `Extension range ${other.start} to ${other.end - 1} overlaps with`;
				fail(`${second} already-defined range ${range.start} to ${range.end - 1}.`, range.at);
			}
		}
	}

	#field(node: FieldNode, parent: ProtoMessage | undefined): ProtoField {
		const field = new ProtoField(this.#file, parent, node, node.isProto3Optional);
		const { name, number, kind, label, defaultValue, defaultAt, numberAt } = node;
		this.#fields.set(field, node);
		if (field.isExtension && label === "required") fail(`The extension ${field.fullName} cannot be required.`, node.typeAt);
		field.hasDefault = defaultValue !== undefined;
		if (field.hasDefault && label === "repeated") fail("Repeated fields can't have default values.", defaultAt);
		if (kind) field.defaultValue = defaultOf(kind, defaultValue);
		if (number <= 0) fail("Field numbers must be positive integers.", numberAt);
		if (!field.isExtension && number > maxFieldNumber) fail(`Field numbers cannot be greater than ${maxFieldNumber}.`, numberAt);
		this.#optional.push({ type: "FieldOptions", scope: field.fullName, nodes: node.options, owner: field });
		this.#add(field.fullName, { kind: "field", field, file: this.#file }, node.nameAt);
		if (node.isProto3Optional && parent)
			this.#add(`${parent.fullName}.${this.#oneofName(name, parent)}`, { kind: "oneof", file: this.#file }, nowhere);
		return field;
	}

	/** The name of the `oneof` that a field with `optional` gets in proto3. */
	#oneofName(field: ByteString, parent: ProtoMessage): ByteString {
		const { fields, oneofs } = this.#messages.get(parent)!;
		const taken = new Set([...fields, ...oneofs].map(({ name }) => name));
		let name = field.startsWith("_") ? field : `_${field}`;
		while (taken.has(name) || this.#scope.get(`${parent.fullName}.${name}`)) name = `X${name}`;
		return name;
	}

	#enum(node: EnumNode, parent: ProtoMessage | undefined): ProtoEnum {
		const file = this.#file;
		const one = new ProtoEnum(file, parent, node.name);
		const { values, reservedRanges, reservedNames, options, nameAt } = node;
		this.#enums.set(one, node);
		if (values.length === 0) fail("Enums must contain at least one value.", nameAt);
		for (const { name, number, options: nodes, nameAt: place } of values) {
			const value = new EnumValue(one, parent?.fullName ?? file.package, name, number);
			one.values.push(value);
			this.#optional.push({ type: "EnumValueOptions", scope: value.fullName, nodes, owner: value });
			this.#add(value.fullName, { kind: "value", value, file }, place);
		}
		for (const { start, end, at } of reservedRanges) {
			if (start > end) fail("Reserved range end number must be greater than start number.", at);
		}
		this.#optional.push({ type: "EnumOptions", scope: one.fullName, nodes: options, owner: one });
		this.#add(one.fullName, { kind: "enum", enum: one, file }, nameAt);
		checkRanges(reservedRanges, (a, b) => a.end >= b.start && b.end >= a.start, 0);
		const names = new Set<ByteString>();
		for (const name of reservedNames) {
			if (names.has(name)) fail(`Enum value "${name}" is reserved multiple times.`, nameAt);
			names.add(name);
		}
		for (const { name, number, nameAt: place } of values) {
			const reserved = reservedRanges.find(({ start, end }) => start <= number && number <= end);
			if (reserved) fail(`Enum value "${name}" uses reserved number ${number}.`, reserved.at);
			if (names.has(name)) fail(`Enum value "${name}" is reserved.`, place);
		}
		return one;
	}

	#service({ name, nameAt, methods, options }: ServiceNode): void {
		const file = this.#file;
		const fullName = file.package === "" ? name : `${file.package}.${name}`;
		for (const { name: method, nameAt: place, options: nodes } of methods) {
			this.#optional.push({ type: "MethodOptions", scope: `${fullName}.${method}`, nodes, owner: undefined });
			this.#add(`${fullName}.${method}`, { kind: "method", file }, place);
		}
		this.#optional.push({ type: "ServiceOptions", scope: fullName, nodes: options, owner: undefined });
		this.#add(fullName, { kind: "service", file }, nameAt);
	}

	#link(): void {
		const { messages, extensions } = this.#file;
		for (const message of messages) this.#linkMessage(message);
		for (const field of extensions) this.#linkField(field);
		for (const { name, methods } of this.#node.services) {
			const scope = this.#file.package === "" ? name : `${this.#file.package}.${name}`;
			for (const { name: method, inputType, inputAt, outputType, outputAt } of methods) {
				this.#messageOf(inputType, `${scope}.${method}`, inputAt);
				this.#messageOf(outputType, `${scope}.${method}`, outputAt);
			}
		}
	}

	#messageOf(name: ByteString, from: ByteString, place: Place): ProtoMessage {
		const symbol = this.#scope.find(name, from);
		if (!symbol) fail(this.#scope.problemOf(name), place);
		return symbol.kind === "message" ? symbol.message : fail(`"${name}" is not a message type.`, place);
	}

	#linkMessage(message: ProtoMessage): void {
		for (const inner of message.messages) this.#linkMessage(inner);
		for (const field of [...message.fields, ...message.extensions]) this.#linkField(field);
		const { fields, oneofs } = this.#messages.get(message)!;
		const done = new Set<number>();
		for (const [i, { oneof }] of fields.entries()) {
			if (oneof === undefined) continue;
			const last = fields[i - 1];
			if (done.has(oneof) && last!.oneof !== oneof) {
				const { name, typeAt } = last!;
				fail(
					`Fields in the same oneof must be defined consecutively. "${name}" cannot be defined before the completion of the "${oneofs[oneof]!.name}" oneof definition.`,
					typeAt,
				);
			}
			done.add(oneof);
		}
		if (done.size < oneofs.length) fail("Oneof must have at least one field.");
	}

	#linkField(field: ProtoField): void {
		const node = this.#fields.get(field)!;
		const { fullName, number } = field;
		if (node.extendee !== undefined) {
			field.owner = this.#messageOf(node.extendee, fullName, node.extendeeAt);
			if (!field.owner.extensionRanges.some(({ start, end }) => start <= number && number < end)) {
				fail(`"${field.owner.fullName}" does not declare ${number} as an extension number.`, node.numberAt);
			}
		}
		if (node.typeName !== "") this.#linkType(field, node);
		const owner = field.owner!;
		let numbers = this.#numbers.get(owner);
		if (!numbers) this.#numbers.set(owner, (numbers = new Map()));
		const other = numbers.get(number);
		if (other) {
			fail(
				field.isExtension
					? `Extension number ${number} has already been used in "${owner.fullName}" by extension "${other.fullName}".`
					: `Field number ${number} has already been used in "${owner.fullName}" by field "${other.name}".`,
				node.numberAt,
			);
		}
		numbers.set(number, field);
	}

	#linkType(field: ProtoField, node: FieldNode): void {
		const { typeName, typeAt, defaultValue, defaultAt } = node;
		const symbol = this.#scope.find(typeName, field.fullName, true);
		if (!symbol) fail(this.#scope.problemOf(typeName), typeAt);
		if (symbol.kind === "message") {
			field.message = symbol.message;
			if (defaultValue !== undefined) fail("Messages can't have default values.", defaultAt);
			return;
		}
		if (symbol.kind !== "enum") fail(`"${typeName}" is not a type.`, typeAt);
		if (node.kind === "group") fail(`"${typeName}" is not a message type.`, typeAt);
		field.kind = "enum";
		field.enum = symbol.enum;
		const { values, fullName } = symbol.enum;
		if (defaultValue === undefined) {
			field.defaultValue = values[0]!.name;
			return;
		}
		if (!/^[A-Za-z_]\w*$/.test(defaultValue)) fail("Default value for an enum field must be an identifier.", defaultAt);
		if (!values.some(({ name }) => name === defaultValue)) {
			fail(`Enum type "${fullName}" has no value named "${defaultValue}".`, defaultAt);
		}
		field.defaultValue = defaultValue;
	}
}

function checkRanges(ranges: readonly RangeNode[], areTogether: (a: RangeNode, b: RangeNode) => boolean, beyond: number): void {
	for (const [i, range] of ranges.entries()) {
		const other = ranges.slice(i + 1).find((next) => areTogether(range, next));
		if (!other) continue;
		const text = `Reserved range ${other.start} to ${other.end - beyond} overlaps with already-defined range`;
		fail(`${text} ${range.start} to ${range.end - beyond}.`, range.at);
	}
}

/** An import that stands there twice is found where it stands last. */
export const placeOfImport = ({ imports }: FileNode, path: ByteString): Place =>
	imports.findLast((one) => one.path === path)?.at ?? nowhere;
