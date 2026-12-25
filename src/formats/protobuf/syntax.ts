import type { ByteString } from "../../common/bstr.ts";
import type { Place } from "./tokenizer.ts";

/** What stands in a `.proto` file, before names are looked up. */

export type ScalarName =
	| "double"
	| "float"
	| "int64"
	| "uint64"
	| "int32"
	| "fixed64"
	| "fixed32"
	| "bool"
	| "string"
	| "bytes"
	| "uint32"
	| "sfixed32"
	| "sfixed64"
	| "sint32"
	| "sint64";

export type FieldKind = ScalarName | "group" | "message" | "enum";

export type Label = "optional" | "required" | "repeated";

export type OptionValue =
	| { readonly kind: "identifier" | "string" | "aggregate"; readonly text: ByteString }
	| { readonly kind: "integer"; readonly integer: bigint }
	| { readonly kind: "float"; readonly float: number };

export interface OptionNode {
	readonly names: readonly { readonly text: ByteString; readonly isExtension: boolean }[];
	readonly value: OptionValue;
	readonly nameAt: Place;
	readonly valueAt: Place;
}

export interface FieldNode {
	label: Label | undefined;
	/** Nothing if the type is a name that has to be looked up. */
	kind: FieldKind | undefined;
	typeName: ByteString;
	name: ByteString;
	number: number;
	/** The value as text: bytes for strings, and the word itself if the type is a name. */
	defaultValue: ByteString | undefined;
	jsonName: ByteString | undefined;
	options: OptionNode[];
	/** The place of its `oneof` in the message. */
	oneof: number | undefined;
	/** The message that an extension is for. */
	extendee: ByteString | undefined;
	/** `optional` stands before it in a file of proto3. */
	isProto3Optional: boolean;
	typeAt: Place;
	nameAt: Place;
	numberAt: Place;
	defaultAt: Place;
	jsonNameAt: Place;
	extendeeAt: Place;
}

/** Numbers from `start` to before `end`; in enums, to `end`. */
export interface RangeNode {
	readonly start: number;
	end: number;
	options: OptionNode[];
	readonly at: Place;
}

export interface EnumValueNode {
	readonly name: ByteString;
	readonly number: number;
	readonly options: OptionNode[];
	readonly nameAt: Place;
	readonly numberAt: Place;
}

export interface EnumNode {
	readonly name: ByteString;
	readonly nameAt: Place;
	readonly values: EnumValueNode[];
	readonly options: OptionNode[];
	readonly reservedRanges: RangeNode[];
	readonly reservedNames: ByteString[];
}

export interface OneofNode {
	readonly name: ByteString;
	readonly options: OptionNode[];
}

export interface MessageNode {
	name: ByteString;
	nameAt: Place;
	/** Made for the pairs of a map. */
	readonly isMapEntry: boolean;
	readonly fields: FieldNode[];
	readonly messages: MessageNode[];
	readonly enums: EnumNode[];
	readonly oneofs: OneofNode[];
	readonly extensions: FieldNode[];
	readonly extensionRanges: RangeNode[];
	readonly reservedRanges: RangeNode[];
	readonly reservedNames: ByteString[];
	readonly options: OptionNode[];
}

export interface MethodNode {
	readonly name: ByteString;
	readonly inputType: ByteString;
	readonly outputType: ByteString;
	readonly options: OptionNode[];
	readonly nameAt: Place;
	readonly inputAt: Place;
	readonly outputAt: Place;
}

export interface ServiceNode {
	readonly name: ByteString;
	readonly nameAt: Place;
	readonly methods: MethodNode[];
	readonly options: OptionNode[];
}

export interface ImportNode {
	readonly path: ByteString;
	readonly isPublic: boolean;
	readonly at: Place;
}

export type Syntax = "proto2" | "proto3" | "editions";

export interface FileNode {
	syntax: Syntax;
	syntaxAt: Place;
	package: ByteString;
	packageAt: Place;
	readonly imports: ImportNode[];
	readonly messages: MessageNode[];
	readonly enums: EnumNode[];
	readonly services: ServiceNode[];
	readonly extensions: FieldNode[];
	readonly options: OptionNode[];
}

/** The greatest number that a field can have. */
export const maxFieldNumber = 536870911;
