import type { Header } from "../../../common/block.ts";
import type { Settings } from "../../../common/settings.ts";
import { type DataType, DateTime64Type, DateTimeType, DecimalType, FixedStringType, makeNullable, types } from "../../../types/index.ts";
import { type ColumnDescription, ColumnsDescription } from "../../columns.ts";
import type { MySqlPool } from "./pool.ts";
import { allRows } from "./rows.ts";

/** Columns of tables in MySQL. */

const header: Header = [
	{ name: "table_name", type: types.string },
	{ name: "column_name", type: types.string },
	{ name: "column_type", type: types.string },
	{ name: "is_nullable", type: types.uint8 },
	{ name: "is_unsigned", type: types.uint8 },
	{ name: "length", type: types.uint64 },
	{ name: "precision", type: types.uint64 },
	{ name: "scale", type: types.uint64 },
	{ name: "column_comment", type: types.string },
];

export const quoteText = (text: string): string => `'${text.replace(/['\\]/g, "\\$&").replaceAll("\0", "\\0")}'`;

const integers: Readonly<Record<string, readonly [signed: DataType, unsigned: DataType]>> = {
	tinyint: [types.int8, types.uint8],
	smallint: [types.int16, types.uint16],
	int: [types.int32, types.uint32],
	mediumint: [types.int32, types.uint32],
	integer: [types.int32, types.uint32],
	bigint: [types.int64, types.uint64],
};

interface TypeFacts {
	readonly isUnsigned: boolean;
	readonly length: number;
	readonly precision: number;
	readonly scale: number;
}

/** The type for one like `decimal(10,2) unsigned`. `support` is the setting `mysql_datatypes_support_level`. */
function typeOf(declared: string, { isUnsigned, length, precision, scale }: TypeFacts, support: ReadonlySet<string>): DataType {
	const [name = ""] = declared.split(/[( ]/, 1);
	const pair = integers[name];
	if (pair) return pair[isUnsigned ? 1 : 0];
	switch (name) {
		case "float":
			return types.float32;
		case "double":
			return types.float64;
		case "date":
			if (support.has("date2date32")) return types.date32;
			return support.has("date2string") ? types.string : types.date;
		case "binary":
			return new FixedStringType(Math.max(length, 1));
		case "datetime":
		case "timestamp":
			return support.has("datetime64") && (name === "datetime" || scale > 0) ? new DateTime64Type(scale) : new DateTimeType();
		case "bit":
			return types.uint64;
		case "numeric":
		case "decimal":
			return support.has("decimal") && precision <= 38 ? new DecimalType(precision, scale) : types.string;
		default:
			return types.string;
	}
}

/** The columns of some tables, by table. Those that do not exist are left out. */
export async function fetchColumns(
	pool: MySqlPool,
	database: string,
	tables: readonly string[],
	settings: Settings,
): Promise<Map<string, ColumnsDescription>> {
	const found = new Map<string, ColumnDescription[]>();
	if (tables.length === 0) return new Map();
	const support = new Set(settings.string("mysql_datatypes_support_level").split(",").filter(Boolean));
	const usesNulls = settings.bool("external_table_functions_use_nulls");
	const conditions = [
		...(database ? [` TABLE_SCHEMA = ${quoteText(database)}`] : []),
		` TABLE_NAME IN (${tables.map(quoteText).join(",")})`,
	];
	const query = `SELECT  TABLE_NAME AS table_name, COLUMN_NAME AS column_name, COLUMN_TYPE AS column_type, IS_NULLABLE = 'YES' AS is_nullable, COLUMN_TYPE LIKE '%unsigned' AS is_unsigned, CHARACTER_MAXIMUM_LENGTH AS length, NUMERIC_PRECISION AS numeric_precision, IF(ISNULL(NUMERIC_SCALE), DATETIME_PRECISION, NUMERIC_SCALE) AS scale, COLUMN_COMMENT AS column_comment FROM INFORMATION_SCHEMA.COLUMNS WHERE ${conditions.join(" AND ")} ORDER BY ORDINAL_POSITION`;
	for (const { columns, rows } of await allRows(pool, { header, query, timeZone: "UTC", maxRows: 65_536 })) {
		const [table, name, declared, isNullable, isUnsigned, length, precision, scale, comment] = columns;
		for (let row = 0; row < rows; row++) {
			const facts = {
				isUnsigned: isUnsigned!.get(row) !== 0,
				length: Number(length!.get(row)),
				precision: Number(precision!.get(row)),
				scale: Number(scale!.get(row)),
			};
			const type = typeOf(declared!.get(row) as string, facts, support);
			const key = table!.get(row) as string;
			let list = found.get(key);
			if (!list) found.set(key, (list = []));
			list.push({
				name: name!.get(row) as string,
				type: usesNulls && isNullable!.get(row) !== 0 ? makeNullable(type) : type,
				comment: comment!.get(row) as string,
			});
		}
	}
	return new Map([...found].map(([name, list]) => [name, new ColumnsDescription(list)]));
}
