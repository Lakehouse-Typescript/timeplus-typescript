import type { NameAndType } from "../../../common/block.ts";
import type { ByteString } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import type { AwsCredentials } from "../../../connectors/s3/signature.ts";
import { parseJson } from "./json.ts";
import { columnsOfSchema, type IcebergSchema } from "./schema.ts";

/** What a catalog knows of a table. */

export const totalNames = ["data-files", "delete-files", "records", "files-size", "position-deletes", "equality-deletes"] as const;

/** Counts of rows, files and bytes; those that a table does not tell are left out. */
export type Totals = Partial<Record<(typeof totalNames)[number], number>>;

export interface Snapshot {
	readonly id: bigint;
	/** Address of the file that lists the manifests. */
	readonly manifestList: ByteString;
	readonly totals: Totals;
}

export interface TableMetadata {
	readonly formatVersion: number;
	readonly uuid: ByteString;
	readonly sequenceNumber: number;
	readonly schemaId: number;
	readonly schema: IcebergSchema;
	readonly columns: readonly NameAndType[];
	/** Where its files are, without a slash at the end. */
	readonly location: ByteString;
	/** A table without rows may have none. */
	readonly snapshot?: Snapshot;
	/** Keys for the files, if the catalog gives some. */
	readonly credentials?: AwsCredentials;
	/** When the keys end, in milliseconds. */
	readonly credentialsEnd?: number;
}

type Json = { readonly [name: string]: unknown };

const broken = (message: string): DbError => new DbError("ICEBERG_CATALOG_ERROR", message);
const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const missing = (what: string): DbError => wrong(`Cannot parse Iceberg table schema: ${what}`);

function schemaOfVersion1({ schema }: Json): IcebergSchema {
	if (!isObject(schema)) throw missing("'schema' field is missing in metadata");
	return schema as unknown as IcebergSchema;
}

function schemaOfVersion2({ "current-schema-id": current, schemas }: Json): IcebergSchema {
	if (current === undefined) throw missing("'current-schema-id' field is missing in metadata");
	if (!Array.isArray(schemas)) throw missing("'schemas' field is missing in metadata");
	if (schemas.length === 0) throw missing("schemas field is empty");
	for (const schema of schemas as readonly IcebergSchema[]) {
		if (schema["schema-id"] === undefined) throw missing("'schema-id' field is missing in schema");
		if (schema["schema-id"] === current) return schema;
	}
	throw wrong('There is no schema with "schema-id" that matches "current-schema-id" in metadata');
}

/** The schema that counts now. Tables of the first version have only one, but some say it the new way. */
function currentSchema(metadata: Json, version: number): IcebergSchema {
	if (version === 2) return schemaOfVersion2(metadata);
	try {
		return schemaOfVersion1(metadata);
	} catch (first) {
		try {
			return schemaOfVersion2(metadata);
		} catch (second) {
			const [one, two] = [first, second].map((error) => `DB::Exception: ${(error as DbError).message}`);
			const problem = "Cannot parse Iceberg table schema both with v1 and v2 methods.";
			throw wrong(`${problem} V1 parsing error: ${one}. V2 parsing error: ${two}`);
		}
	}
}

function currentSnapshot({ "current-snapshot-id": current, snapshots }: Json): Snapshot | undefined {
	if (current === undefined || !Array.isArray(snapshots)) return undefined;
	const snapshot = (snapshots as readonly Json[]).find((one) => {
		if (one["snapshot-id"] === undefined) throw broken("Snapshot missing required field: snapshot-id");
		return String(one["snapshot-id"]) === String(current);
	});
	if (!snapshot) return undefined;
	const { "manifest-list": manifestList, summary } = snapshot;
	if (snapshot["timestamp-ms"] === undefined) throw broken("Snapshot missing required field: timestamp-ms");
	if (manifestList === undefined) throw broken("Snapshot missing required field: manifest-list");
	if (!isObject(summary)) throw broken("Snapshot missing required field: summary");
	if (summary.operation === undefined) throw broken("Snapshot summary missing required field: operation");
	const totals: Totals = {};
	for (const name of totalNames) {
		const text = summary[`total-${name}`];
		if (text !== undefined && text !== "") totals[name] = Number(text);
	}
	return { id: BigInt(current as string | number), manifestList: manifestList as ByteString, totals };
}

/** Checks how an address begins, and takes the slash from its end. */
function plainLocation(location: unknown): ByteString {
	const text = String(location ?? "");
	if (!text.includes("://")) throw new DbError("NOT_IMPLEMENTED", `Unexpected location format: ${text}`);
	return text.replace(/\/+$/, "");
}

/** Reads the answer of a catalog about a table. */
export function readTableMetadata(answer: Uint8Array): TableMetadata {
	const { metadata, config } = (parseJson(answer) ?? {}) as { metadata?: unknown; config?: unknown };
	if (!isObject(metadata)) throw broken("Cannot parse table metadata json string");
	const required = (name: string): unknown => {
		if (metadata[name] === undefined) throw broken(`Table metadata missing required field: ${name}`);
		return metadata[name];
	};
	const formatVersion = Number(required("format-version"));
	const uuid = String(required("table-uuid"));
	const snapshot = currentSnapshot(metadata);
	const schema = currentSchema(metadata, formatVersion);
	const keys = (isObject(config) ? config : {}) as Partial<Record<string, string>>;
	const { "s3.access-key-id": accessKey, "s3.secret-access-key": secretKey = "", "s3.session-token": token } = keys;
	const end = keys["s3.session-token-expires-at-ms"];
	return {
		formatVersion,
		uuid,
		sequenceNumber: Number(metadata["last-sequence-number"] ?? 0),
		schemaId: schema["schema-id"] ?? 0,
		schema,
		columns: columnsOfSchema(schema),
		location: plainLocation(metadata.location),
		...(snapshot && { snapshot }),
		...(accessKey && { credentials: { accessKey, secretKey, token } }),
		...(end !== undefined && { credentialsEnd: Number(end) }),
	};
}
