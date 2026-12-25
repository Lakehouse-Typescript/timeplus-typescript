/** A page to run queries from a browser. Rows of streaming queries are shown as they come. */
export const playPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Timeplus Query</title>
<style>
body { font-family: sans-serif; margin: 1rem; background: #fff; color: #222; }
input, textarea, button { font: inherit; }
textarea { width: 100%; height: 8rem; box-sizing: border-box; font-family: monospace; margin: 0.5rem 0; }
table { border-collapse: collapse; font-family: monospace; margin-top: 0.5rem; }
th, td { border: 1px solid #ccc; padding: 0.2rem 0.5rem; text-align: left; white-space: pre-wrap; }
th { background: #eee; }
#error { color: #b00; white-space: pre-wrap; font-family: monospace; }
</style>
</head>
<body>
<label>User <input id="user" value="default"></label>
<label>Password <input id="password" type="password"></label>
<textarea id="query" spellcheck="false">SELECT 1</textarea>
<button id="run">Run (Ctrl+Enter)</button> <button id="stop" disabled>Stop</button> <span id="state"></span>
<div id="error"></div>
<table id="result"></table>
<script>
const at = (id) => document.getElementById(id);
const MAX_ROWS = 10000;
let running;
function addRow(values, tag) {
	const row = at("result").insertRow();
	for (const value of values) {
		const cell = document.createElement(tag);
		cell.textContent = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
		row.append(cell);
	}
}
async function run() {
	running?.abort();
	const own = (running = new AbortController());
	at("result").replaceChildren();
	at("error").textContent = "";
	at("stop").disabled = false;
	at("state").textContent = "running";
	const start = performance.now();
	let rows = 0;
	try {
		const headers = { Authorization: "Basic " + btoa(at("user").value + ":" + at("password").value) };
		const url = "/?default_format=JSONCompactEachRowWithNames&output_format_json_quote_64bit_integers=1";
		const response = await fetch(url, { method: "POST", body: at("query").value, headers, signal: own.signal });
		if (!response.ok) throw new Error(await response.text());
		const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
		let text = "";
		for (;;) {
			const { value, done } = await reader.read();
			text += value ?? "";
			const lines = text.split("\\n");
			text = done ? "" : lines.pop();
			for (const line of lines) {
				if (line === "") continue;
				if (!line.startsWith("[")) throw new Error(line);
				if (rows <= MAX_ROWS) addRow(JSON.parse(line), rows === 0 ? "th" : "td");
				rows++;
			}
			at("state").textContent = Math.max(0, rows - 1) + " rows, " + ((performance.now() - start) / 1000).toFixed(3) + " s";
			if (done) break;
		}
	} catch (error) {
		if (error.name !== "AbortError") at("error").textContent = error.message;
	}
	if (running === own) at("stop").disabled = true;
}
at("run").onclick = run;
at("stop").onclick = () => running?.abort();
at("query").onkeydown = (event) => {
	if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) run();
};
</script>
</body>
</html>
`;
