import { bytesToString, decodeUtf8, encodeUtf8 } from "../../src/common/bstr.ts";
import { toDbError } from "../../src/common/errors.ts";
import { runLocally } from "../../conformance/local.ts";

/** Runs a query with one thread and gives its rows as tab separated text, or its error. */
export async function run(sql: string, settings: Readonly<Record<string, string>> = {}): Promise<string> {
	try {
		const bytes = await runLocally(encodeUtf8(sql), "TSV", { max_threads: "1", ...settings });
		return decodeUtf8(bytesToString(bytes)).trimEnd();
	} catch (error) {
		return decodeUtf8(toDbError(error).display());
	}
}
