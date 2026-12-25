/** Runs queries on a real Proton server, to compare with. */

const url = process.env.PROTON_URL ?? "http://localhost:8123";
const user = process.env.PROTON_USER ?? "proton";
const password = process.env.PROTON_PASSWORD ?? "proton@t+";

export interface ReferenceResult {
	/** The answer, or the text of the error. */
	text: string;
	bytes: Uint8Array;
	/** Number of the error, 0 if there is none. */
	code: number;
}

export async function reference(
	sql: string,
	format = "TabSeparatedWithNamesAndTypes",
	settings: Record<string, string> = {},
): Promise<ReferenceResult> {
	const query = new URLSearchParams({ default_format: format, ...settings });
	const response = await fetch(`${url}/?${query}`, {
		method: "POST",
		body: sql,
		headers: { authorization: `Basic ${btoa(`${user}:${password}`)}` },
	});
	const bytes = new Uint8Array(await response.arrayBuffer());
	return { bytes, text: new TextDecoder().decode(bytes), code: Number(response.headers.get("x-timeplus-exception-code") ?? 0) };
}
