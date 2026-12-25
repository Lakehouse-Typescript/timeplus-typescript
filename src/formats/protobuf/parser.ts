import type { ByteString } from "../../common/bstr.ts";
import {
	type EnumNode,
	type FieldKind,
	type FieldNode,
	type FileNode,
	type Label,
	type MessageNode,
	maxFieldNumber,
	type OneofNode,
	type OptionNode,
	type OptionValue,
	type RangeNode,
	type ScalarName,
	type ServiceNode,
} from "./syntax.ts";
import { nowhere, type Place, parseInteger, parseString, SchemaProblem, Tokenizer, type TokenKind } from "./tokenizer.ts";

/** Parses `.proto` files as Google's compiler does, up to the first thing that is wrong. */

const kinds: ReadonlySet<string> = new Set<ScalarName | "group">([
	"double",
	"float",
	"uint64",
	"fixed64",
	"fixed32",
	"bool",
	"string",
	"group",
	"bytes",
	"uint32",
	"sfixed32",
	"sfixed64",
	"int32",
	"int64",
	"sint32",
	"sint64",
]);
const labels: ReadonlySet<string> = new Set<Label>(["optional", "required", "repeated"]);

const maxInt32 = 2147483647;
const maxInt64 = 9223372036854775807n;
const maxUInt32 = 4294967295n;
const maxUInt64 = 18446744073709551615n;

/** Greatest values of the integers, as they are written in defaults. */
const greatest: Readonly<Partial<Record<FieldKind, bigint>>> = {
	int32: BigInt(maxInt32),
	sint32: BigInt(maxInt32),
	sfixed32: BigInt(maxInt32),
	int64: maxInt64,
	sint64: maxInt64,
	sfixed64: maxInt64,
	uint32: maxUInt32,
	fixed32: maxUInt32,
	uint64: maxUInt64,
	fixed64: maxUInt64,
};

const newMessage = (parts: Partial<MessageNode> = {}): MessageNode => ({
	name: "",
	nameAt: nowhere,
	isMapEntry: false,
	fields: [],
	messages: [],
	enums: [],
	oneofs: [],
	extensions: [],
	extensionRanges: [],
	reservedRanges: [],
	reservedNames: [],
	options: [],
	...parts,
});

const newField = (parts: Partial<FieldNode> = {}): FieldNode => ({
	label: undefined,
	kind: undefined,
	typeName: "",
	name: "",
	number: 0,
	defaultValue: undefined,
	jsonName: undefined,
	options: [],
	oneof: undefined,
	extendee: undefined,
	isProto3Optional: false,
	typeAt: nowhere,
	nameAt: nowhere,
	numberAt: nowhere,
	defaultAt: nowhere,
	jsonNameAt: nowhere,
	extendeeAt: nowhere,
	...parts,
});

/** `my_field` gives `MyFieldEntry`. */
const entryName = (field: ByteString): ByteString =>
	`${field.replace(/(?:^|_)_*([^_]?)/g, (_all, first: string) => (first >= "a" && first <= "z" ? first.toUpperCase() : first))}Entry`;

/** What the name of a type can be: one of the types that are there always, or a word to look up. */
interface TypeWord {
	readonly kind: FieldKind | undefined;
	readonly name: ByteString;
}

/** True if an option has one plain name, and this one. */
export const isNamed = ({ names }: OptionNode, name: string): boolean =>
	names.length === 1 && !names[0]!.isExtension && names[0]!.text === name;

export const isTrue = ({ value }: OptionNode): boolean => value.kind === "identifier" && value.text === "true";

class Parser {
	readonly #words: Tokenizer;
	/** False if errors about options cannot tell where these stand. */
	readonly #knowsPlaces: boolean;
	readonly #file: FileNode = {
		syntax: "proto2",
		syntaxAt: nowhere,
		package: "",
		packageAt: nowhere,
		imports: [],
		messages: [],
		enums: [],
		services: [],
		extensions: [],
		options: [],
	};

	constructor(text: ByteString, knowsPlaces: boolean) {
		this.#knowsPlaces = knowsPlaces;
		this.#words = new Tokenizer(text);
		this.#words.next();
	}

	#fail(message: string, { line, column }: Place = this.#words.current): never {
		throw new SchemaProblem({ line, column }, message);
	}

	#isAt(text: string): boolean {
		return this.#words.current.text === text;
	}

	#isKind(kind: TokenKind): boolean {
		return this.#words.current.kind === kind;
	}

	#tryTake(text: string): boolean {
		if (!this.#isAt(text)) return false;
		this.#words.next();
		return true;
	}

	#take(text: string, problem = `Expected "${text}".`): void {
		if (!this.#tryTake(text)) this.#fail(problem);
	}

	#takeKind(kind: TokenKind, problem: string): ByteString {
		if (!this.#isKind(kind)) this.#fail(problem);
		const { text } = this.#words.current;
		this.#words.next();
		return text;
	}

	#identifier(problem = "Expected identifier."): ByteString {
		return this.#takeKind("identifier", problem);
	}

	#bigInteger(max: bigint, problem: string): bigint {
		if (!this.#isKind("integer")) this.#fail(problem);
		const value = parseInteger(this.#words.current.text, max);
		if (value === undefined) this.#fail("Integer out of range.");
		this.#words.next();
		return value;
	}

	#integer(problem: string): number {
		return Number(this.#bigInteger(BigInt(maxInt32), problem));
	}

	#signedInteger(problem: string): number {
		const isNegative = this.#tryTake("-");
		const value = Number(this.#bigInteger(BigInt(isNegative ? maxInt32 + 1 : maxInt32), problem));
		return isNegative ? -value : value;
	}

	#number(): number {
		const { kind, text } = this.#words.current;
		let value: number;
		if (kind === "float") value = Number(text);
		else if (kind === "integer") {
			const integer = parseInteger(text, maxUInt64);
			if (integer === undefined && text.startsWith("0")) this.#fail("Integer out of range.");
			value = Number(integer ?? text);
		} else if (text === "inf") value = Number.POSITIVE_INFINITY;
		else if (text === "nan") value = Number.NaN;
		else this.#fail("Expected number.");
		this.#words.next();
		return value;
	}

	#string(problem: string): ByteString {
		let text = parseString(this.#takeKind("string", problem));
		while (this.#isKind("string")) {
			text += parseString(this.#words.current.text);
			this.#words.next();
		}
		return text;
	}

	/** The place where the next word stands. */
	#here(): Place {
		const { line, column } = this.#words.current;
		return { line, column };
	}

	parse(): FileNode {
		const file = this.#file;
		if (this.#isAt("syntax") || this.#isAt("edition")) this.#syntax();
		let hasPackage = false;
		while (!this.#isKind("end")) {
			if (this.#tryTake(";")) continue;
			if (this.#isAt("message")) file.messages.push(this.#message());
			else if (this.#isAt("enum")) file.enums.push(this.#enum());
			else if (this.#isAt("service")) file.services.push(this.#service());
			else if (this.#isAt("extend")) this.#extend(file);
			else if (this.#isAt("import")) this.#import();
			else if (this.#isAt("package")) {
				if (hasPackage) this.#fail("Multiple package definitions.");
				hasPackage = true;
				this.#package();
			} else if (this.#isAt("option")) file.options.push(this.#optionStatement());
			else this.#fail('Expected top-level statement (e.g. "message").');
		}
		return file;
	}

	#syntax(): void {
		const isEdition = this.#isAt("edition");
		this.#file.syntaxAt = this.#here();
		this.#words.next();
		this.#take("=");
		const place = this.#here();
		const syntax = this.#string("Expected syntax identifier.");
		this.#take(";");
		if (isEdition) {
			if (syntax !== "2023") this.#fail(`Unknown edition "${syntax}".`, place);
			this.#file.syntax = "editions";
		} else if (syntax === "proto2" || syntax === "proto3") this.#file.syntax = syntax;
		else {
			const known = 'This parser only recognizes "proto2" and "proto3".';
			this.#fail(`Unrecognized syntax identifier "${syntax}".  ${known}`, place);
		}
	}

	#package(): void {
		const file = this.#file;
		file.packageAt = this.#here();
		this.#words.next();
		file.package = this.#identifier();
		while (this.#tryTake(".")) file.package += `.${this.#identifier()}`;
		this.#take(";");
	}

	#import(): void {
		const at = this.#here();
		this.#words.next();
		const isPublic = this.#tryTake("public");
		if (!isPublic) this.#tryTake("weak");
		const path = this.#string("Expected a string naming the file to import.");
		this.#file.imports.push({ path, isPublic, at });
		this.#take(";");
	}

	/** Reads what stands in braces, which begin here; `read` reads one statement. */
	#block(what: string, read: () => void): void {
		this.#take("{");
		while (!this.#tryTake("}")) {
			if (this.#isKind("end")) this.#fail(`Reached end of input in ${what} (missing '}').`);
			if (!this.#tryTake(";")) read();
		}
	}

	#message(): MessageNode {
		this.#words.next();
		const nameAt = this.#here();
		const message = newMessage({ nameAt, name: this.#identifier("Expected message name.") });
		this.#messageBlock(message);
		return message;
	}

	#messageBlock(message: MessageNode): void {
		this.#block("message definition", () => this.#messageStatement(message));
		const { options, extensionRanges, reservedRanges } = message;
		const isSet = options.some((option) => isNamed(option, "message_set_wire_format") && isTrue(option));
		const max = isSet ? maxInt32 : maxFieldNumber + 1;
		for (const range of [...extensionRanges, ...reservedRanges]) if (range.end === Number.POSITIVE_INFINITY) range.end = max;
		const entry = options.find(({ names: [name] }) => !name!.isExtension && name!.text === "map_entry");
		if (entry) {
			this.#fail(
				"map_entry should not be set explicitly. Use map<KeyType, ValueType> instead.",
				this.#knowsPlaces ? entry.nameAt : nowhere,
			);
		}
	}

	#messageStatement(message: MessageNode): void {
		if (this.#isAt("message")) message.messages.push(this.#message());
		else if (this.#isAt("enum")) message.enums.push(this.#enum());
		else if (this.#isAt("extensions")) this.#extensions(message);
		else if (this.#isAt("reserved")) {
			this.#reserved(message, "field name", (isFirst) => {
				const problem = isFirst ? "Expected field name or number range." : "Expected field number range.";
				return this.#range((isStart) => this.#integer(isStart ? problem : "Expected integer."), 1);
			});
		} else if (this.#isAt("extend")) this.#extend(message);
		else if (this.#isAt("option")) message.options.push(this.#optionStatement());
		else if (this.#isAt("oneof")) this.#oneof(message);
		else {
			const field = newField();
			message.fields.push(field);
			this.#field(field, message);
		}
	}

	#oneof(message: MessageNode): void {
		this.#words.next();
		const oneof: OneofNode = { name: this.#identifier("Expected oneof name."), options: [] };
		const index = message.oneofs.push(oneof) - 1;
		this.#take("{");
		do {
			if (this.#isKind("end")) this.#fail("Reached end of input in oneof definition (missing '}').");
			if (this.#isAt("option")) {
				oneof.options.push(this.#optionStatement());
				continue;
			}
			if (labels.has(this.#words.current.text)) {
				this.#fail("Fields in oneofs must not have labels (required / optional / repeated).");
			}
			const field = newField({ label: "optional", oneof: index });
			message.fields.push(field);
			this.#fieldBehindLabel(field, message);
		} while (!this.#tryTake("}"));
	}

	#extend(owner: Pick<MessageNode, "extensions" | "messages">): void {
		this.#words.next();
		let extendeeAt = this.#here();
		const extendee = this.#userType();
		this.#take("{");
		do {
			if (this.#isKind("end")) this.#fail("Reached end of input in extend definition (missing '}').");
			const field = newField({ extendee, extendeeAt });
			extendeeAt = nowhere;
			owner.extensions.push(field);
			this.#field(field, owner);
		} while (!this.#tryTake("}"));
	}

	#field(field: FieldNode, owner: Pick<MessageNode, "messages">): void {
		const { text } = this.#words.current;
		const { syntax } = this.#file;
		if (labels.has(text)) {
			if (syntax === "editions" && text === "optional") {
				this.#fail(
					'Label "optional" is not supported in editions. By default, all singular fields have presence unless features.field_presence is set.',
				);
			}
			if (syntax === "editions" && text === "required") {
				this.#fail('Label "required" is not supported in editions, use features.field_presence = LEGACY_REQUIRED.');
			}
			this.#words.next();
			field.label = text as Label;
			field.isProto3Optional = text === "optional" && syntax === "proto3";
		}
		this.#fieldBehindLabel(field, owner);
	}

	#fieldBehindLabel(field: FieldNode, owner: Pick<MessageNode, "messages">): void {
		field.typeAt = this.#here();
		const map = this.#fieldType(field);
		const nameAt = this.#here();
		field.nameAt = nameAt;
		field.name = this.#identifier("Expected field name.");
		this.#take("=", "Missing field number.");
		field.numberAt = this.#here();
		field.number = this.#integer("Expected field number.");
		this.#fieldOptions(field);
		if (field.kind === "group") {
			const group = newMessage({ name: field.name, nameAt });
			owner.messages.push(group);
			if (!/^[A-Z]/.test(group.name)) this.#fail("Group names must start with a capital letter.", nameAt);
			field.typeName = group.name;
			field.name = group.name.toLowerCase();
			if (!this.#isAt("{")) this.#fail("Missing group body.");
			this.#messageBlock(group);
		} else this.#take(";");
		if (map) this.#addPairs(field, map, owner);
	}

	/** Adds the message that a pair of a map is. */
	#addPairs(field: FieldNode, [key, value]: readonly [TypeWord, TypeWord], { messages }: Pick<MessageNode, "messages">): void {
		const options = field.options.filter(({ names: [name] }) => !name!.isExtension && name!.text === "features");
		const part = (name: string, number: number, { kind, name: typeName }: TypeWord): FieldNode =>
			newField({ name, number, label: "optional", kind, typeName, options });
		field.typeName = entryName(field.name);
		messages.push(newMessage({ name: field.typeName, isMapEntry: true, fields: [part("key", 1, key), part("value", 2, value)] }));
	}

	/** Reads the type; gives those of the pairs of a map. */
	#fieldType(field: FieldNode): readonly [TypeWord, TypeWord] | undefined {
		let word: TypeWord | undefined;
		if (this.#tryTake("map")) {
			if (this.#isAt("<")) {
				if (field.oneof !== undefined) this.#fail("Map fields are not allowed in oneofs.");
				if (field.label) this.#fail("Field labels (required/optional/repeated) are not allowed on map fields.");
				if (field.extendee !== undefined) this.#fail("Map fields are not allowed to be extensions.");
				field.label = "repeated";
				this.#words.next();
				const key = this.#type();
				this.#take(",");
				const value = this.#type();
				this.#take(">");
				return [key, value];
			}
			word = { kind: undefined, name: "map" };
		}
		if (!field.label) {
			if (this.#file.syntax === "proto2") this.#fail('Expected "required", "optional", or "repeated".');
			field.label = "optional";
		}
		const { kind, name } = word ?? this.#type();
		field.kind = kind;
		field.typeName = name;
		return undefined;
	}

	#type(): TypeWord {
		const { text } = this.#words.current;
		if (!kinds.has(text)) return { kind: undefined, name: this.#userType() };
		if (text === "group" && this.#file.syntax === "editions") {
			this.#fail(
				"Group syntax is no longer supported in editions. To get group behavior you can specify features.message_encoding = DELIMITED on a message field.",
			);
		}
		this.#words.next();
		return { kind: text as FieldKind, name: "" };
	}

	#userType(): ByteString {
		if (kinds.has(this.#words.current.text)) this.#fail("Expected message type.");
		let name = this.#tryTake(".") ? "." : "";
		name += this.#identifier("Expected type name.");
		while (this.#tryTake(".")) name += `.${this.#identifier()}`;
		return name;
	}

	#fieldOptions(field: FieldNode): void {
		if (!this.#tryTake("[")) return;
		do {
			if (this.#isAt("default")) this.#default(field);
			else if (this.#isAt("json_name")) {
				if (field.jsonName !== undefined) this.#fail('Already set option "json_name".');
				field.jsonNameAt = this.#here();
				this.#words.next();
				this.#take("=");
				field.jsonName = this.#string("Expected string for JSON name.");
			} else field.options.push(this.#option());
		} while (this.#tryTake(","));
		this.#take("]");
	}

	#default(field: FieldNode): void {
		if (field.defaultValue !== undefined) this.#fail('Already set option "default".');
		this.#words.next();
		this.#take("=");
		field.defaultAt = this.#here();
		field.defaultValue = this.#defaultValue(field.kind);
	}

	#defaultValue(kind: FieldKind | undefined): ByteString {
		const max = kind && greatest[kind];
		if (max !== undefined) {
			const isNegative = this.#tryTake("-");
			if (isNegative && /^[uf]/.test(kind!)) this.#fail("Unsigned field can't have negative default value.");
			const value = this.#bigInteger(isNegative ? max + 1n : max, "Expected integer for field default value.");
			return `${isNegative ? "-" : ""}${value}`;
		}
		switch (kind) {
			case "float":
			case "double":
				return `${this.#tryTake("-") ? "-" : ""}${this.#number()}`;
			case "bool":
				if (!this.#isAt("true") && !this.#isAt("false")) this.#fail('Expected "true" or "false".');
				return this.#identifier();
			case "string":
				return this.#string("Expected string for field default value.");
			case "bytes":
				return this.#string("Expected string.");
			case "group":
				return this.#fail("Messages can't have default values.");
			default: {
				const { text } = this.#words.current;
				this.#words.next();
				return text;
			}
		}
	}

	#optionStatement(): OptionNode {
		this.#words.next();
		const option = this.#option();
		this.#take(";");
		return option;
	}

	#option(): OptionNode {
		const nameAt = this.#here();
		const names = [this.#optionName()];
		while (this.#tryTake(".")) names.push(this.#optionName());
		this.#take("=");
		const valueAt = this.#here();
		return { names, nameAt, valueAt, value: this.#optionValue() };
	}

	#optionName(): { text: ByteString; isExtension: boolean } {
		if (!this.#tryTake("(")) return { text: this.#identifier(), isExtension: false };
		let text = this.#isKind("identifier") ? this.#identifier() : "";
		while (this.#tryTake(".")) text += `.${this.#identifier()}`;
		this.#take(")");
		return { text, isExtension: true };
	}

	#optionValue(): OptionValue {
		const isNegative = this.#tryTake("-");
		const { kind, text } = this.#words.current;
		switch (kind) {
			case "end":
				return this.#fail("Unexpected end of stream while parsing option value.");
			case "identifier":
				if (isNegative) this.#fail("Invalid '-' symbol before identifier.");
				return { kind, text: this.#identifier() };
			case "string":
				if (isNegative) this.#fail("Invalid '-' symbol before string.");
				return { kind, text: this.#string("Expected string.") };
			case "integer": {
				const integer = parseInteger(text, isNegative ? maxInt64 + 1n : maxUInt64);
				if (integer !== undefined) {
					this.#words.next();
					return { kind, integer: isNegative ? -integer : integer };
				}
				break;
			}
			case "float":
				break;
			default:
				if (text !== "{") this.#fail("Expected option value.");
				return { kind: "aggregate", text: this.#aggregate() };
		}
		const float = this.#number();
		return { kind: "float", float: isNegative ? -float : float };
	}

	/** Takes the words up to the brace that closes the one that stands here. */
	#aggregate(): ByteString {
		this.#words.next();
		const words: ByteString[] = [];
		for (let depth = 1; !this.#isKind("end"); this.#words.next()) {
			if (this.#isAt("{")) depth++;
			else if (this.#isAt("}") && --depth === 0) {
				this.#words.next();
				return words.join(" ");
			}
			words.push(this.#words.current.text);
		}
		return this.#fail("Unexpected end of stream while parsing aggregate value.");
	}

	/** Reads `start to end`; `beyond` is how far behind the last number the end is. */
	#range(read: (isStart: boolean) => number, beyond: number): RangeNode {
		const at = this.#here();
		const start = read(true);
		let last = start;
		if (this.#tryTake("to")) last = this.#tryTake("max") ? Number.POSITIVE_INFINITY : read(false);
		return { start, end: last + beyond, options: [], at };
	}

	#extensions(message: MessageNode): void {
		this.#words.next();
		const ranges: RangeNode[] = [];
		const bound = (isStart: boolean): number => {
			const number = this.#integer(isStart ? "Expected field number range." : "Expected integer.");
			if (number === maxInt32) this.#fail("Field number out of bounds.");
			return number;
		};
		do ranges.push(this.#range(bound, 1));
		while (this.#tryTake(","));
		if (this.#isAt("[")) {
			const options = this.#options();
			for (const range of ranges) range.options = options;
		}
		this.#take(";");
		message.extensionRanges.push(...ranges);
	}

	/** Reads options in brackets, if there are some. */
	#options(): OptionNode[] {
		const options: OptionNode[] = [];
		if (!this.#tryTake("[")) return options;
		do options.push(this.#option());
		while (this.#tryTake(","));
		this.#take("]");
		return options;
	}

	#reserved(
		{ reservedNames, reservedRanges }: Pick<MessageNode, "reservedNames" | "reservedRanges">,
		what: string,
		range: (isFirst: boolean) => RangeNode,
	): void {
		this.#words.next();
		const isEdition = this.#file.syntax === "editions";
		if (this.#isKind("string")) {
			if (isEdition) this.#fail("Reserved names must be identifiers in editions, not string literals.");
			do reservedNames.push(this.#string(`Expected ${what} string literal.`));
			while (this.#tryTake(","));
		} else if (this.#isKind("identifier")) {
			if (!isEdition) this.#fail("Reserved names must be string literals. (Only editions supports identifiers.)");
			do reservedNames.push(this.#identifier(`Expected ${what} identifier.`));
			while (this.#tryTake(","));
		} else {
			let isFirst = true;
			do {
				reservedRanges.push(range(isFirst));
				isFirst = false;
			} while (this.#tryTake(","));
		}
		this.#take(";");
	}

	#enum(): EnumNode {
		this.#words.next();
		const nameAt = this.#here();
		const name = this.#identifier("Expected enum name.");
		const node: EnumNode = { name, nameAt, values: [], options: [], reservedRanges: [], reservedNames: [] };
		this.#block("enum definition", () => {
			if (this.#isAt("option")) node.options.push(this.#optionStatement());
			else if (this.#isAt("reserved")) {
				this.#reserved(node, "enum value", (isFirst) => {
					const problem = isFirst ? "Expected enum value or number range." : "Expected enum number range.";
					const range = this.#range((isStart) => this.#signedInteger(isStart ? problem : "Expected integer."), 0);
					range.end = Math.min(range.end, maxInt32);
					return range;
				});
			} else this.#enumValue(node);
		});
		this.#checkAliases(node);
		return node;
	}

	#enumValue({ values }: EnumNode): void {
		const nameAt = this.#here();
		const name = this.#identifier("Expected enum constant name.");
		this.#take("=", "Missing numeric value for enum constant.");
		const numberAt = this.#here();
		const number = this.#signedInteger("Expected integer.");
		const options = this.#options();
		this.#take(";");
		values.push({ name, number, options, nameAt, numberAt });
	}

	#checkAliases({ name, options, values }: EnumNode): void {
		const aliases = options.filter((option) => isNamed(option, "allow_alias"));
		if (aliases.length === 0) return;
		if (!aliases.some(isTrue)) {
			this.#fail(`"${name}" declares 'option allow_alias = false;' which has no effect. Please remove the declaration.`);
		}
		if (new Set(values.map(({ number }) => number)).size === values.length) {
			this.#fail(
				`"${name}" declares support for enum aliases but no enum values share field numbers. Please remove the unnecessary 'option allow_alias = true;' declaration.`,
			);
		}
	}

	#service(): ServiceNode {
		this.#words.next();
		const nameAt = this.#here();
		const service: ServiceNode = { nameAt, name: this.#identifier("Expected service name."), methods: [], options: [] };
		this.#block("service definition", () => {
			if (this.#isAt("option")) service.options.push(this.#optionStatement());
			else this.#method(service);
		});
		return service;
	}

	#method({ methods }: ServiceNode): void {
		this.#take("rpc");
		const nameAt = this.#here();
		const name = this.#identifier("Expected method name.");
		const message = (): [Place, ByteString] => {
			this.#take("(");
			this.#tryTake("stream");
			const type: [Place, ByteString] = [this.#here(), this.#userType()];
			this.#take(")");
			return type;
		};
		const [inputAt, inputType] = message();
		this.#take("returns");
		const [outputAt, outputType] = message();
		const options: OptionNode[] = [];
		if (this.#isAt("{")) this.#block("method options", () => options.push(this.#methodOption()));
		else this.#take(";");
		methods.push({ name, nameAt, inputAt, inputType, outputAt, outputType, options });
	}

	#methodOption(): OptionNode {
		if (!this.#isAt("option")) this.#fail('Expected "option".');
		return this.#optionStatement();
	}
}

/** Parses the text of a file; throws a {@link SchemaProblem} for the first thing that is wrong. */
export const parseFile = (text: ByteString, knowsPlaces = true): FileNode => new Parser(text, knowsPlaces).parse();
