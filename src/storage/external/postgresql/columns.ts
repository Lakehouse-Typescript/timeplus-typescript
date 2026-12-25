import { DbError } from "../../../common/errors.ts";
import type { Settings } from "../../../common/settings.ts";
import type { PostgresConnection } from "../../../connectors/postgresql/connection.ts";
import { PostgresError } from "../../../connectors/postgresql/errors.ts";
import { ArrayType, type DataType, DateTime64Type, DecimalType, makeNullable, types } from "../../../types/index.ts";
import { type ColumnDescription, ColumnsDescription } from "../../columns.ts";
import type { PostgresPool } from "./pool.ts";

/** Columns and names of tables in PostgreSQL. */

export const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The text as a constant; what a backslash means there without the `E` depends on settings of the server. */
export const quoteText = (text: string): string => {
	const doubled = text.replaceAll("'", "''");
	return doubled.includes("\\") ? `E'${doubled.replaceAll("\\", "\\\\")}'` : `'${doubled}'`;
};

const plain: Readonly<Record<string, DataType>> = {
	smallint: types.int16,
	integer: types.int32,
	bigint: types.int64,
	boolean: types.uint8,
	real: types.float32,
	"double precision": types.float64,
	serial: types.uint32,
	bigserial: types.uint64,
	date: types.date,
	uuid: types.uuid,
};

const widestDecimal = 76;

function elementType(name: string): DataType {
	const known = plain[name];
	if (known) return known;
	if (name.startsWith("timestamp")) return new DateTime64Type(6);
	if (!name.startsWith("numeric")) return types.string;
	const parts = name.match(/\((\d+),(-?\d+)\)$/);
	if (!parts) return new DecimalType(38, 19);
	const [precision, scale] = [Number(parts[1]), Number(parts[2])];
	if (precision > widestDecimal)
		throw new DbError("ARGUMENT_OUT_OF_BOUND", `Wrong precision: it must be between 1 and 76, got ${precision}`);
	if (scale < 0 || scale > precision) {
		throw new DbError("ARGUMENT_OUT_OF_BOUND", "Negative scales and scales larger than precision are not supported");
	}
	return new DecimalType(precision, scale);
}

const arrayOf = (type: DataType, dimensions: number): DataType => (dimensions === 0 ? type : arrayOf(new ArrayType(type), dimensions - 1));

/** The table as errors name it. */
const labelOf = (schema: string, table: string): string => (schema ? `${quoteName(schema)}.${quoteName(table)}` : table);

/** PostgreSQL does not always know how many dimensions an array has. A row of the table tells it. */
async function dimensionsOf(connection: PostgresConnection, schema: string, table: string, column: string): Promise<number> {
	const label = labelOf(schema, table);
	const from = schema ? label : quoteName(table);
	const name = quoteName(column);
	const [first] = await connection.execute(`SELECT ${name} IS NULL, array_ndims(${name}) FROM ${from} LIMIT 1`);
	if (!first) throw new DbError("BAD_ARGUMENTS", `PostgreSQL relation containing arrays cannot be empty: ${label}`);
	if (first[0] === "t") throw new DbError("BAD_ARGUMENTS", `PostgreSQL array cannot be NULL: ${label}.${name}`);
	if (first[1] === null) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`PostgreSQL cannot infer dimensions of an empty array: ${label}.${name}. Make sure no empty array values in the first row.`,
		);
	}
	return Number(first[1]);
}

/** Runs queries that only read and see the same state. */
async function reading<Result>(connection: PostgresConnection, work: () => Promise<Result>): Promise<Result> {
	await connection.execute("BEGIN READ ONLY");
	try {
		const result = await work();
		await connection.execute("COMMIT");
		return result;
	} catch (error) {
		await connection.execute("ROLLBACK").catch(() => connection.close());
		throw error;
	}
}

/** The columns of a table; undefined if there is no such table. */
export function fetchColumns(
	pool: PostgresPool,
	schema: string,
	table: string,
	settings: Settings,
): Promise<ColumnsDescription | undefined> {
	const usesNulls = settings.bool("external_table_functions_use_nulls");
	const place = `relname = ${quoteText(table)} AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = ${quoteText(schema || "public")})`;
	const query = `SELECT attname, format_type(atttypid, atttypmod), attnotnull, attndims FROM pg_attribute WHERE attrelid = (SELECT oid FROM pg_class WHERE ${place}) AND NOT attisdropped AND attnum > 0 ORDER BY attnum ASC`;
	const read = async (connection: PostgresConnection): Promise<ColumnsDescription | undefined> => {
		const columns: ColumnDescription[] = [];
		for (const [name, declared, isRequired, dimensions] of await connection.execute(query)) {
			const element = elementType(declared!.replace(/(\[\])+$/, ""));
			const type = usesNulls && isRequired === "f" ? makeNullable(element) : element;
			const depth = declared!.endsWith("[]") ? Number(dimensions) || (await dimensionsOf(connection, schema, table, name!)) : 0;
			columns.push({ name: name!, type: arrayOf(type, depth), comment: "" });
		}
		return columns.length > 0 ? new ColumnsDescription(columns) : undefined;
	};
	return pool.use(async (connection) => {
		try {
			return await reading(connection, () => read(connection));
		} catch (error) {
			if (error instanceof PostgresError && error.state === "42P01") return undefined;
			if (error instanceof DbError) error.addMessage("while fetching postgresql table structure");
			throw error;
		}
	});
}

export const missingTable = (schema: string, table: string): DbError =>
	new DbError("UNKNOWN_TABLE", `PostgreSQL table ${labelOf(schema, table)} does not exist`);

/** The tables of some schemas, separated by commas. Those of several have the schema before their name. */
export function fetchTables(pool: PostgresPool, schemas: string): Promise<string[]> {
	const names = schemas.split(",").map((name) => name.trim());
	return pool.use(async (connection) => {
		const tables: string[] = [];
		for (const schema of names) {
			const query = `SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = ${quoteText(schema || "public")}`;
			for (const [table] of await connection.execute(query)) tables.push(names.length > 1 ? `${schema}.${table}` : table!);
		}
		return tables;
	});
}
