import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import type { LiteralValue, SettingChange } from "../../parser/ast.ts";
import { formatLiteral } from "../../parser/index.ts";
import type { Json } from "./json.ts";
import type { Answer, RestRequest } from "./request.ts";
import { describeHistory, readTables, type TableRow } from "./streams.ts";

/** `/v1/ddl/inputs`: ports of the server that rows come in by. */

const secret = /password|passwd|secret|token|api_?key|access_key|session_key|private_key|oauth|bearer|authorization|credentials/i;

function settingJson({ name, value }: SettingChange): Json {
	if (secret.test(name)) return "******";
	const { type, value: inner } = value as LiteralValue & { value: unknown };
	if (type === "null") return null;
	if (type === "string") return decodeUtf8(inner as string);
	return typeof inner === "number" || typeof inner === "bigint" || typeof inner === "boolean" ? inner : decodeUtf8(formatLiteral(value));
}

/** The text of a setting; empty if there is none. */
function settingText(settings: readonly SettingChange[], name: string): string {
	const value = settings.find((setting) => setting.name.toLowerCase() === name)?.value;
	return value?.type === "string" ? decodeUtf8(value.value) : "";
}

async function describeColumns(request: RestRequest, { database, name }: TableRow): Promise<Json[]> {
	const quote = (text: string): string => `'${text.replace(/['\\]/g, "\\$&")}'`;
	const where = `database = ${quote(database)} AND table = ${quote(name)} ORDER BY position`;
	const columns = ["name", "type", "default_kind", "default_expression", "comment"] as const;
	const rows = await request.read(columns, `system.columns WHERE ${where}`);
	return rows.map(({ name: column, type, default_kind: kind, default_expression: expression, comment }) => ({
		name: column,
		// Proton looks for the name that the type has in ClickHouse.
		nullable: false,
		type,
		...(kind === "DEFAULT" && expression !== "" && { default: expression }),
		...(kind === "ALIAS" && expression !== "" && { alias: expression }),
		...(comment !== "" && { comment }),
	}));
}

export async function listInputs(request: RestRequest): Promise<Answer> {
	const { path, database, context } = request;
	const name = path.get("input") ?? "";
	if (!context.catalog.database(encodeUtf8(database))) {
		return request.refuse("UNKNOWN_DATABASE", `Database '${database}' does not exist.`, 404);
	}
	const rows = (await readTables(request, name)).filter((row) => row.is_input === "1");
	if (name !== "" && rows.length === 0) {
		return request.refuse("UNKNOWN_STREAM", `No input named '${name}' in database '${database}'`, 404);
	}
	const data: Json[] = [];
	for (const row of rows) {
		const table = context.catalog.get({ database: encodeUtf8(row.database), name: encodeUtf8(row.name) });
		const settings = table.definition?.storage?.settings ?? [];
		const targets = settingText(settings, "target_stream") || settingText(settings, "target_streams");
		data.push({
			name: row.name,
			database: row.database,
			engine: row.engine,
			uuid: row["to_string(uuid)"],
			type: settingText(settings, "type"),
			target_streams: targets === "" ? [] : targets.split(",").map((target) => target.trim()),
			created_by: "",
			last_modified_by: "",
			created_at: 0,
			last_modified_at: 0,
			...describeHistory(request, table),
			...(name !== "" && {
				settings: Object.fromEntries(settings.map((setting) => [setting.name, settingJson(setting)])),
				columns: await describeColumns(request, row),
			}),
		});
	}
	return request.done({ data });
}
