import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { chooseHttpCompressionMethod } from "../../common/compression/index.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { QueryContext } from "../../interpreter/context.ts";
import { executeQuery } from "../../interpreter/execute.ts";
import { errorMessage } from "../error-text.ts";
import { ResultOutput } from "../http/output.ts";
import { ownParameters, progressText } from "../http/query-handler.ts";
import { outputOf, writeRows } from "../run-rows.ts";
import { checkSchema, type JsonObject, textOf, writeJson } from "./json.ts";
import { type Answer, errorBody, type RestRequest } from "./request.ts";

/** `/v1/search`: runs a query and sends its rows. */

function check(payload: JsonObject): string | undefined {
	const problem = checkSchema(
		{
			required: { query: "string" },
			optional: { mode: "string", end_time: "string", start_time: "string", offset: "int", page_size: "int" },
		},
		payload,
	);
	if (problem) return problem;
	const { mode, offset, page_size: size } = payload;
	if (mode !== undefined && !["standard", "verbose", "table"].includes(textOf(mode))) {
		return `Invalid 'mode': ${textOf(mode)}, only support 'standard', 'verbose', 'table'`;
	}
	if ((offset === undefined) !== (size === undefined)) return "Missing 'limit' or 'page_size";
	return offset !== undefined && (Number(offset) < 0 || Number(size) <= 0) ? "Invalid 'limit' or 'page_size" : undefined;
}

const lineOf = (body: JsonObject): Uint8Array => Buffer.from(`${writeJson(body)}\n`, "utf8");

/** Takes the settings from the payload and from the parameters, and gives the format of the rows. */
function applyParameters({ context: { settings }, form }: RestRequest, mode: string): string {
	if (mode === "verbose") {
		settings.set("asterisk_include_materialized_columns", "1");
		settings.set("asterisk_include_alias_columns", "1");
	} else if (mode === "table") settings.set("query_mode", mode);
	settings.set("unnest_subqueries", "1");
	let format = "JSONCompact";
	const changes: [string, string][] = [];
	for (const [name, value] of form) {
		if (name === "default_format" && value !== "") format = value;
		else if (!ownParameters.has(name) || name === "default_format" || name === "database")
			changes.push([name.replace(/^param_/, ""), value]);
	}
	settings.change(changes);
	return format;
}

export async function search(request: RestRequest): Promise<Answer | undefined> {
	const { exchange, session, context, form } = request;
	const { response } = exchange;
	const payload = await request.payload();
	const refusal = request.refuseIf(check(payload));
	if (refusal) return { ...refusal, body: `${writeJson(refusal.body)}\n` };
	const format = applyParameters(request, textOf(payload.mode ?? "verbose"));
	const { settings } = context;
	const [start, end] = [textOf(payload.start_time), textOf(payload.end_time)];
	const query = new QueryContext(session, {
		queryId: form.get("x-timeplus-request-id") || form.get("x-proton-request-id") || context.queryId,
		settings,
		timeRange: { ...(start !== "" && { start: encodeUtf8(start) }), ...(end !== "" && { end: encodeUtf8(end) }) },
	});
	const { offset, page_size: size } = payload;
	const limit = offset === undefined ? "" : ` LIMIT ${textOf(offset)}, ${textOf(size)}`;
	const accepted = exchange.request.headers.first("accept-encoding");
	const output = new ResultOutput(response, {
		method: chooseHttpCompressionMethod(accepted),
		level: settings.number("http_zlib_compression_level"),
		blocks: undefined,
		holdBack: 0,
	});
	// Proton sends these numbers before there are any. It compresses for clients that accept it, but does not tell them.
	response.summary = () => progressText(undefined);
	const stopWatching = exchange.onGone(() =>
		query.abort.abort(new DbError("ABORTED", "Client has dropped the connection, cancel the query.")),
	);
	try {
		const result = await executeQuery(encodeUtf8(`SELECT * FROM (${textOf(payload.query)})${limit}`), query);
		await writeRows(result, query, outputOf(result, query, format).output, (bytes) => output.write(bytes));
	} catch (thrown) {
		const error = toDbError(thrown);
		if (!response.hasStarted) response.status = 500;
		await output.write(lineOf(errorBody(error.code, decodeUtf8(errorMessage(error)), query.queryId)));
	} finally {
		stopWatching();
	}
	await output.end();
	return undefined;
}
