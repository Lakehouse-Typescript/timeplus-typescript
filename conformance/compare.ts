/** Runs many queries here and on a real Proton at once, and shows those whose answers differ. */
import { bytesToString, decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";

export interface CompareOptions {
	readonly settings?: Record<string, string>;
	readonly format?: string;
	/** How many differences are shown. */
	readonly show?: number;
	/** Texts of errors have to be the same too, but for what Proton adds about the place in the query. */
	readonly messages?: boolean;
}

const plainMessage = (text: string): string =>
	text
		.trim()
		.replace(/ \(version [^)]*\)$/, "")
		.replace(/: ?while executing '.*'(?=\. \()/s, "")
		.replace(/: ?While (?:processing|executing) .*(?=\. \()/s, "");

/** Gives the number of queries with different answers. */
export async function compareQueries(name: string, queries: readonly string[], options: CompareOptions = {}): Promise<number> {
	const { settings = {}, format = "TabSeparatedWithNamesAndTypes", show = 20, messages = true } = options;
	let different = 0;
	const check = async (sql: string): Promise<void> => {
		const { bytes, text, code } = await reference(sql, format, settings);
		const theirs = code === 0 ? bytesToString(bytes) : plainMessage(text);
		let ours: string;
		try {
			ours = bytesToString(await runLocally(encodeUtf8(sql), format, settings));
		} catch (error) {
			const failure = toDbError(error);
			ours = plainMessage(decodeUtf8(failure.display()));
			if (failure.code === code && (!messages || code === 0)) return;
		}
		if (ours === theirs || different++ >= show) return;
		const shown = (answer: string) => answer.trimEnd().replaceAll("\n", " | ").slice(0, 400);
		console.log(`${sql.slice(0, 1000)}\n    here:   ${shown(ours)}\n    Proton: ${shown(code === 0 ? decodeUtf8(theirs) : theirs)}`);
	};
	for (let i = 0; i < queries.length; i += 64) await Promise.all(queries.slice(i, i + 64).map(check));
	console.log(`${name}: ${queries.length - different} of ${queries.length} are the same`);
	return different;
}
