import type { ByteString } from "../../common/bstr.ts";
import type { FieldKind, Label, RangeNode, Syntax } from "./syntax.ts";

/** The messages, fields and enums of schemas, with all names looked up. */

/** What editions let a file choose; the older syntaxes have fixed choices. */
export interface Features {
	readonly field_presence: "EXPLICIT" | "IMPLICIT" | "LEGACY_REQUIRED";
	readonly enum_type: "OPEN" | "CLOSED";
	readonly repeated_field_encoding: "PACKED" | "EXPANDED";
	readonly utf8_validation: "NONE" | "VERIFY";
	readonly message_encoding: "LENGTH_PREFIXED" | "DELIMITED";
	readonly json_format: "ALLOW" | "LEGACY_BEST_EFFORT";
}

export type Plain = bigint | number | boolean | ByteString;

/** Options that have been read: their values by their names, and what was chosen among the features. */
export class Options {
	readonly values = new Map<string, Plain>();
	readonly features = new Map<string, string>();
	/** Numbers of the fields that were set, with those of the messages around them, as in `21.1`. */
	readonly paths = new Set<string>();
	/** Those of them that were set as a whole. */
	readonly aggregates = new Set<string>();

	isTrue(name: string): boolean {
		return this.values.get(name) === true;
	}
}

abstract class Descriptor {
	readonly file: ProtoFile;
	readonly name: ByteString;
	readonly fullName: ByteString;
	readonly options = new Options();
	features!: Features;

	constructor(file: ProtoFile, scope: ByteString, name: ByteString) {
		this.file = file;
		this.name = name;
		this.fullName = scope === "" ? name : `${scope}.${name}`;
	}
}

export class EnumValue extends Descriptor {
	readonly owner: ProtoEnum;
	readonly number: number;

	constructor(owner: ProtoEnum, scope: ByteString, name: ByteString, number: number) {
		super(owner.file, scope, name);
		this.owner = owner;
		this.number = number;
	}
}

export class ProtoEnum extends Descriptor {
	readonly parent: ProtoMessage | undefined;
	readonly values: EnumValue[] = [];

	constructor(file: ProtoFile, parent: ProtoMessage | undefined, name: ByteString) {
		super(file, parent?.fullName ?? file.package, name);
		this.parent = parent;
	}
}

export class ProtoField extends Descriptor {
	readonly number: number;
	label: Label;
	kind: FieldKind;
	/** The message that has it; for extensions, the one that is extended. */
	owner: ProtoMessage | undefined;
	readonly isExtension: boolean;
	/** It stands in a `oneof`, or has `optional` before it in proto3. */
	readonly isInOneof: boolean;
	message: ProtoMessage | undefined;
	enum: ProtoEnum | undefined;
	hasDefault = false;
	/** What a reader has to assume if the field is not there. */
	defaultValue: Plain = "";

	constructor(
		file: ProtoFile,
		parent: ProtoMessage | undefined,
		field: { name: ByteString; number: number; label: Label | undefined; kind: FieldKind | undefined; extendee: unknown; oneof: unknown },
		isProto3Optional: boolean,
	) {
		super(file, parent?.fullName ?? file.package, field.name);
		this.number = field.number;
		this.label = field.label ?? "optional";
		this.kind = field.kind ?? "message";
		this.isExtension = field.extendee !== undefined;
		this.owner = this.isExtension ? undefined : parent;
		this.isInOneof = field.oneof !== undefined || isProto3Optional;
	}

	get isRepeated(): boolean {
		return this.label === "repeated";
	}

	get isMap(): boolean {
		return this.kind === "message" && this.message!.isMapEntry;
	}

	/** Values can stand together without the number of the field before each of them. */
	get isPackable(): boolean {
		return this.isRepeated && !["string", "bytes", "group", "message"].includes(this.kind);
	}

	get isPacked(): boolean {
		return this.isPackable && this.features.repeated_field_encoding === "PACKED";
	}

	/** Readers can tell whether the field was written. */
	get hasPresence(): boolean {
		if (this.isRepeated) return false;
		return this.kind === "message" || this.kind === "group" || this.isInOneof || this.features.field_presence !== "IMPLICIT";
	}
}

export class ProtoMessage extends Descriptor {
	readonly parent: ProtoMessage | undefined;
	readonly isMapEntry: boolean;
	readonly fields: ProtoField[] = [];
	readonly extensions: ProtoField[] = [];
	readonly messages: ProtoMessage[] = [];
	readonly enums: ProtoEnum[] = [];
	extensionRanges: readonly RangeNode[] = [];

	constructor(file: ProtoFile, parent: ProtoMessage | undefined, name: ByteString, isMapEntry: boolean) {
		super(file, parent?.fullName ?? file.package, name);
		this.parent = parent;
		this.isMapEntry = isMapEntry;
	}

	/** One of the messages of Google that hold a single value, so that it can be left out. */
	get isWrapper(): boolean {
		return wrappers.has(this.fullName);
	}
}

const wrappers: ReadonlySet<string> = new Set(
	["Double", "Float", "Int64", "UInt64", "Int32", "UInt32", "String", "Bytes", "Bool"].map((type) => `google.protobuf.${type}Value`),
);

export class ProtoFile {
	readonly path: ByteString;
	readonly package: ByteString;
	readonly syntax: Syntax;
	readonly messages: ProtoMessage[] = [];
	readonly enums: ProtoEnum[] = [];
	readonly extensions: ProtoField[] = [];
	readonly publicImports: ProtoFile[] = [];
	readonly options = new Options();
	features!: Features;

	constructor(path: ByteString, packageName: ByteString, syntax: Syntax) {
		this.path = path;
		this.package = packageName;
		this.syntax = syntax;
	}

	message(fullName: ByteString): ProtoMessage | undefined {
		const find = (messages: readonly ProtoMessage[]): ProtoMessage | undefined => {
			for (const message of messages) {
				if (message.fullName === fullName) return message;
				const inner = fullName.startsWith(`${message.fullName}.`) ? find(message.messages) : undefined;
				if (inner) return inner;
			}
			return undefined;
		};
		return find(this.messages);
	}
}
