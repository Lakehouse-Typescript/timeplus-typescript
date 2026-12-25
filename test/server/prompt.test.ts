import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { colourQuery } from "../../src/client/coloured-query.ts";
import { describeSyntaxError } from "../../src/client/errors.ts";
import { highlight } from "../../src/client/highlight.ts";
import { History } from "../../src/client/history.ts";
import { LineEditor } from "../../src/client/line-editor.ts";
import { type Answer, Prompt } from "../../src/client/prompt.ts";
import { Suggestions } from "../../src/client/suggestions.ts";

function historyOf(...queries: string[]): History {
	const history = new History(undefined, () => {});
	for (const query of queries) history.add(query);
	return history;
}

/** The text after some keys, with | where the cursor is. */
function edit(text: string, keys: string, history = historyOf()): string {
	const editor = new LineEditor(history);
	editor.set(text);
	for (const key of keys.split(" ")) if (!editor.press(key)) editor.insert(key);
	return editor.characters.toSpliced(editor.cursor, 0, "|").join("");
}

describe("Text that is written in the client", () => {
	it("moves by characters, words and lines", () => {
		assert.equal(edit("select one, two", "C-left left M-b"), "select |one, two");
		assert.equal(edit("ab\ncde\nf", "up up home"), "|ab\ncde\nf");
		assert.equal(edit("ab\ncde\nf", "up end right end"), "ab\ncde\nf|");
	});

	it("cuts and puts back", () => {
		assert.equal(edit("select one, two  three", "C-w M-backspace"), "select one, |");
		assert.equal(edit("select one, two  three", "C-w M-backspace C-y"), "select one, two  three|");
		assert.equal(edit("abc\ndef\nghi", "up C-u"), "abc\n|\nghi");
		assert.equal(edit("abc\ndef\nghi", "home C-u"), "|ghi");
		assert.equal(edit("a b", "C-w left C-w C-y M-y"), "b| ");
	});

	it("changes words", () => {
		assert.equal(edit("select 'éa' from t", "home M-u M-c M-l"), "SELECT 'Éa' from| t");
		assert.equal(edit("abc", "C-t"), "acb|");
		assert.equal(edit("abc", "home insert x y"), "xy|c");
	});

	it("goes through the history", () => {
		const history = historyOf("select 1", "show databases", "select 2");
		assert.equal(edit("draft", "up up down down", history), "draft|");
		assert.equal(edit("sel", "M-p M-p", history), "select 1|");
		assert.equal(edit("", "M-. M-.", history), "databases|");
	});
});

/** A terminal without a screen: gives the keys to a prompt and tells what it answers and writes. */
async function ask(keys: readonly string[], { history = historyOf(), isMultiline = false, words = [] as string[] } = {}) {
	const input = new PassThrough();
	let written = "";
	const suggestions = new Suggestions();
	suggestions.add(words);
	const output = { columns: 40, rows: 10, write: (text: string) => (written += text) };
	const prompt = new Prompt({ input, output, history, suggestions, isColoured: true, isMultiline });
	prompt.open();
	const answer: Promise<Answer> = prompt.read(":) ");
	for (const key of keys) {
		input.write(key);
		await new Promise((done) => setImmediate(done));
	}
	const { line, isAborted } = await answer;
	prompt.close();
	return { line, isAborted, written, hasMore: prompt.hasMore };
}

describe("The prompt of the client", () => {
	it("gives the line at Enter, and none at Ctrl-C and Ctrl-D", async () => {
		assert.equal((await ask(["select 1", "\x1b[D", "2\r"])).line, "select 21");
		assert.deepEqual([(await ask(["select 1\x03"])).isAborted, (await ask(["\x04"])).line], [true, undefined]);
		assert.equal((await ask(["a\rb\r"])).hasMore, true);
	});

	it("takes pasted lines and new lines within a query", async () => {
		assert.equal((await ask(["\x1b[200~select 1,\r\n\t2\x1b[201~", "\r"])).line, "select 1,\n\t2");
		assert.equal((await ask(["select 1\r", ";", "\r"], { isMultiline: true })).line, "select 1\n;");
	});

	it("finds queries of earlier times", async () => {
		const history = historyOf("select 1", "show databases", "select 2");
		assert.equal((await ask(["\x12sel", "\x12", "\r"], { history })).line, "select 1");
		assert.equal((await ask(["\x12zzz", "\x7f\x7f\x7fsel", "\r"], { history })).line, "select 2");
		assert.equal((await ask(["\x12sel\x07", "\x12sel", "\r"], { history })).line, "select 2");
		assert.equal((await ask(["x\x12sel", "\x07", "\r"], { history })).line, "x");
	});

	it("completes words", async () => {
		assert.equal((await ask(["prewh\t\r"])).line, "PREWHERE");
		const { line, written } = await ask(["to_d\t", "\t", "\r"], { words: ["to_date", "to_date32"] });
		assert.equal(line, "to_date");
		assert.match(written, /to_date\S*\s+\S*to_date\S*32/);
	});
});

describe("What the client shows", () => {
	it("colours queries while they are written", () => {
		assert.deepEqual(highlight(Array.from("f(1) é")), ["", "33", "32", "33", "", "31"]);
		assert.deepEqual(highlight(Array.from("12345")), ["32", "32;4", "32", "32", "32"]);
	});

	it("colours queries that were read", () => {
		const plain = (text: string): string => text.replaceAll("\x1b[", "<").replaceAll("<0m", "<>");
		assert.equal(plain(colourQuery("SELECT\n  f(a) AS b")), "<1mSELECT<>\n  <0;33mf<><0;33m(<><0;36ma<><0;33m)<> <1mAS<> <0;32mb<>");
	});

	it("marks where a query is wrong", () => {
		const message = "Syntax error: failed at position 1 ('\\'): \\?. Unrecognized token: '\\'";
		assert.equal(describeSyntaxError(message, "\\?").split("\n\n").at(-1), "Unrecognized token: '\\'");
	});
});

describe("The history of the client", () => {
	const folder = mkdtempSync(join(tmpdir(), "history-"));
	after(() => rmSync(folder, { recursive: true }));

	it("is kept in a file, each query once", () => {
		const path = join(folder, "new");
		const history = new History(path, () => {});
		for (const query of ["select 1", "select 2,\n3", "select 2,\n3", "select 1"]) history.add(query);
		assert.deepEqual(new History(path, () => {}).entries, ["select 2,\n3", "select 1"]);
		const lines = readFileSync(path, "utf8").split("\n");
		assert.match(lines[0]!, /^### \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
		assert.deepEqual([lines[1], lines[3], lines[5]], ["select 1", "select 2,\x173", "select 1"]);
	});

	it("reads files without times", () => {
		const path = join(folder, "old");
		writeFileSync(path, "select 1\nselect 2\nselect 1\n");
		let told = "";
		const { entries } = new History(path, (text) => (told = text));
		assert.deepEqual(entries, ["select 2", "select 1"]);
		assert.match(told, /is in old format\. 3 lines, 2 unique lines/);
	});
});
