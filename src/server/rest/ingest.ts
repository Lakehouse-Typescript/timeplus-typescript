import { bytesToString, encodeUtf8 } from "../../common/bstr.ts";
import { chooseCompressionMethod, decompressStream, joinBytes } from "../../common/compression/index.ts";
import { QueryContext } from "../../interpreter/context.ts";
import { executeQuery } from "../../interpreter/execute.ts";
import { JsonFieldError, JsonFields } from "./json-fields.ts";
import type { Answer, RestRequest } from "./request.ts";

/** Rows that come as `{"columns": ["a", "b"], "data": [[1, 2], [3, 4]]}`. */

async function readBody({ exchange: { request } }: RestRequest): Promise<Uint8Array> {
	const { headers, body } = request;
	const method = chooseCompressionMethod("", headers.first("content-encoding"));
	const pieces: Uint8Array[] = [];
	for await (const piece of method === "none" ? body : decompressStream(method, body)) pieces.push(piece);
	return joinBytes(pieces);
}

/** Turns `["a", "b"]` into `("a", "b")`, or says what is wrong. */
function columnList(field: Uint8Array | undefined): { list: string } | { problem: string } {
	if (!field) return { problem: "Invalid Request, 'columns' field is missing" };
	const text = bytesToString(field);
	if (!/^\[.*\]$/s.test(text)) return { problem: "Invalid Request, 'columns' field is invalid" };
	return { list: `(${text.slice(1, -1)})` };
}

async function* once(bytes: Uint8Array): AsyncGenerator<Uint8Array, void> {
	yield bytes;
}

export async function ingest(request: RestRequest): Promise<Answer> {
	const { session, context, database, path } = request;
	const stream = path.get("stream") ?? "";
	if (stream === "") return request.refuse("BAD_REQUEST_PARAMETER", "Stream is empty");
	const { settings } = context;
	settings.set("date_time_input_format", "best_effort");
	settings.set("input_format_json_read_numbers_as_strings", "1");

	const bytes = await readBody(request);
	let fields: ReadonlyMap<string, Uint8Array>;
	try {
		fields = new JsonFields(bytes).read();
	} catch (error) {
		if (!(error instanceof JsonFieldError)) throw error;
		return request.refuse("INCORRECT_DATA", error.message);
	}
	const columns = columnList(fields.get("columns"));
	if ("problem" in columns) return request.refuse("INCORRECT_DATA", columns.problem);
	const data = fields.get("data");
	if (!data) return request.refuse("INCORRECT_DATA", "Invalid Request, missing 'data' field");
	const query = new QueryContext(session, { queryId: context.queryId, settings, input: once(data) });
	const target = encodeUtf8(`${database}.\`${stream}\``);
	const { insert } = await executeQuery(`INSERT into ${target} ${columns.list} FORMAT JSONCompactEachRow `, query);
	await insert?.finish();
	return request.done();
}

/** Proton looks for the name of the stream in the wrong place, so that this never works there. */
export const ingestRaw = (request: RestRequest): Answer => request.refuse("INVALID_CONFIG_PARAMETER", "Stream is empty");
