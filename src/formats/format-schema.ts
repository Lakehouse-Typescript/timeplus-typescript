import type { ByteString } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import type { FormatServices } from "../common/format-services.ts";
import type { FormatSettings } from "../serialization/index.ts";

/** The files that the settings `format_schema` and `output_format_schema` name. */

/** Extensions of files with schemas, by their formats. */
export const schemaExtensions: Readonly<Record<string, string>> = { Protobuf: "proto", CapnProto: "capnp", Avro: "avsc" };

/** The format that a file with a schema is for, or nothing. */
export function formatOfSchemaFile(name: string): string {
	const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
	return name.includes(".") ? (Object.keys(schemaExtensions).find((format) => schemaExtensions[format] === extension) ?? "") : "";
}

export interface SchemaPlace {
	/** Relative to the folder for schemas. */
	readonly path: ByteString;
	/** The name of the message in it; empty for formats that have only one. */
	readonly message: ByteString;
}

/** Stands in for services where there are none. */
const nowhere: FormatServices = {
	schemaFolder: "/format_schemas/",
	readSchema: () => undefined,
	writeSchema: () => {},
	askRegistry: async () => {
		throw new DbError("UNACCEPTABLE_URL", "Schema registries cannot be reached from here");
	},
};

export const servicesOf = ({ settings }: FormatSettings): FormatServices => settings.services ?? nowhere;

/** Takes `.` and `..` out of a path; nothing if it leads out of the folder. */
function insideOf(path: string): string | undefined {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (part === "..") {
			if (parts.pop() === undefined) return undefined;
		} else if (part !== "" && part !== ".") parts.push(part);
	}
	return parts.join("/");
}

/** Throws if a path is not one in the folder for schemas; gives it as it can be read. */
export function schemaPath(path: string, setting: string, { schemaFolder: folder, anywhere }: FormatServices): string {
	if (path.startsWith("/")) {
		if (anywhere) return path;
		throw new DbError("BAD_ARGUMENTS", `Absolute path in the '${setting}' setting is prohibited: ${path}`);
	}
	if (insideOf(path) === undefined) {
		if (anywhere) return `/${insideOf(`${folder}${path}`.replace(/^\/+/, "")) ?? ""}`;
		throw new DbError(
			"BAD_ARGUMENTS",
			`Path in the 'format_schema' setting shouldn't go outside the 'format_schema_path' directory: ${folder} (${path} not in ${folder})`,
		);
	}
	return path;
}

/** Finds out which file and which message `format_schema` stands for. */
export function schemaPlace(schema: ByteString, format: string, needsMessage: boolean, services: FormatServices): SchemaPlace {
	if (schema === "") {
		throw new DbError("BAD_ARGUMENTS", `The format ${format} requires a schema. The corresponding setting should be set`);
	}
	const extension = schemaExtensions[format];
	const colon = needsMessage ? schema.indexOf(":") : schema.length;
	let path = schema.slice(0, colon);
	if (needsMessage && (colon <= 0 || colon === schema.length - 1 || !/[^/]/.test(path))) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`Format schema requires the 'format_schema' setting to have the 'schema_file:message_name' format${extension ? `, e.g. 'schema.${extension}:Message'` : ""}. Got '${schema}'`,
		);
	}
	const name = path.slice(path.lastIndexOf("/") + 1);
	// A point at the start of a name begins no extension.
	if (extension && name.lastIndexOf(".") <= 0) path += `.${extension}`;
	return { path: schemaPath(path, "format_schema", services), message: schema.slice(colon + 1) };
}

/** The error for a file that is not there. */
export class NoSchemaFile extends DbError {
	constructor({ schemaFolder }: FormatServices, path: string) {
		const reason = "errno: 2, strerror: No such file or directory";
		super("FILE_DOESNT_EXIST", `Cannot open file ${path.startsWith("/") ? path : schemaFolder + path}, ${reason}: , ${reason}`);
	}

	override display(): string {
		return super.display().replace("DB::Exception", "DB::ErrnoException");
	}
}

/** The text of the file that `format_schema` stands for; nothing if there is no such file. */
export function readFormatSchema(settings: FormatSettings, format: string): ByteString | undefined {
	const services = servicesOf(settings);
	return services.readSchema(schemaPlace(settings.schema.formatSchema, format, false, services).path);
}
