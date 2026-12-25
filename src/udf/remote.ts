import { type Column, concatColumns } from "../columns/index.ts";
import { Block, type Header } from "../common/block.ts";
import { bytesToString } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { InputBlock } from "../formats/input-format.ts";
import { createInput, createOutput } from "../formats/registry.ts";
import type { FunctionContext } from "../functions/function.ts";
import { type FormatSettings, formatSettingsFrom } from "../serialization/index.ts";
import { urlParts, type WebAccess } from "../storage/http.ts";
import type { DataType } from "../types/index.ts";
import type { RemoteFunction } from "./definition.ts";
import { pendingColumn, type ScalarRunner } from "./scalar.ts";

/** Functions that another server computes. It gets a table in the format JSONColumns, and gives one back that has a column `result`. */

/** The error for a result that has no rows. Proton waits for some until the time is over. */
export function noRows(timeout: number): DbError {
	return new DbError("TIMEOUT_EXCEEDED", `read block timeout after ${Math.ceil(timeout / 5) * 5} milliseconds.`);
}

export const resultHeader = (type: DataType): Header => [{ name: "result", type }];

/** Reads a table, and does not look at what stands behind the last row that is needed. */
function resultOf(body: Uint8Array, header: Header, rows: number, settings: FormatSettings, timeout: number): Column {
	const format = createInput("JSONColumns", header, settings, {});
	const parts: Column[] = [];
	try {
		format.feed(new ByteReader(body), true);
		for (let missing = rows; missing > 0; ) {
			const read = format.read() as InputBlock | undefined;
			if (!read) break;
			parts.push(read.block.columns[0]!.column);
			missing -= read.block.rows;
		}
	} catch (error) {
		const known = toDbError(error);
		throw known.codeName === "CANNOT_PARSE_INPUT_ASSERTION_FAILED"
			? known.addMessage("The result format is invalid, which should be 'JSONColumns'")
			: known;
	}
	if (parts.length === 0) throw noRows(timeout);
	return concatColumns(parts);
}

/** Makes requests for one call of a function. */
export function remoteRunner(
	{ arguments: parameters, url, auth, readTimeout }: RemoteFunction,
	web: WebAccess | undefined,
	types: readonly DataType[],
	resultType: DataType,
	{ settings, queryId, onEnd }: FunctionContext,
): ScalarRunner {
	const formatSettings = formatSettingsFrom(settings);
	const header = parameters.map(({ name }, i) => ({ name, type: types[i]! }));
	const headers = new Headers({ "Content-Type": "application/json", "x-timeplus-query-id": `from-${queryId}` });
	if (auth) headers.set(auth.name, auth.value);
	const ending = new AbortController();
	onEnd?.(() => ending.abort());

	const ask = async (body: Uint8Array): Promise<Uint8Array> => {
		const failed = (message: string, status: number): DbError =>
			new DbError("REMOTE_CALL_FAILED", `Call remote uri ${url} failed, message: ${message}, http_status: ${status}`);
		if (!web || !/^https?:/i.test(url)) throw failed("Unkown Exception", -1);
		const signal = AbortSignal.any([ending.signal, AbortSignal.timeout(readTimeout)]);
		let status: number;
		let answer: Uint8Array;
		try {
			const request = { method: "POST", headers, body: body as Uint8Array<ArrayBuffer>, redirect: "manual", signal } as const;
			const response = await web.fetch(urlParts(url).url, request);
			({ status } = response);
			answer = new Uint8Array(await response.arrayBuffer());
		} catch {
			throw failed("Unkown Exception", 500);
		}
		if (status !== 200) throw failed(bytesToString(answer), status);
		return answer;
	};

	return (args, rows) => {
		const output = createOutput("JSONColumns", header, formatSettings);
		output.write(
			new Block(
				header.map((column, i) => ({ ...column, column: args[i]! })),
				rows,
			),
		);
		output.finish();
		const work = ask(output.take()).then((body) => resultOf(body, resultHeader(resultType), rows, formatSettings, readTimeout));
		return pendingColumn(work);
	};
}
