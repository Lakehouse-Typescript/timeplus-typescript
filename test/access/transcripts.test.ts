import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { replay, Server } from "./support.ts";

/**
 * What a real Proton answers when users with different rights send statements. A transcript has parts that start with `## title`, each for a
 * server of its own. Lines with `user> statement`, or `user@session> statement` if the session lasts, are followed by the answer, indented.
 */
const folder = new URL("transcripts/", import.meta.url);

for (const file of readdirSync(folder).sort()) {
	for (const part of readFileSync(new URL(file, folder), "utf8").split(/^## /m).slice(1)) {
		const [title, ...lines] = part.trimEnd().split("\n") as [string, ...string[]];
		test(`${file.replace(".txt", "")}: ${title}`, async (t) => {
			// The recording uses max_threads = 0 (automatic) with a profile limit of eight.
			if (file === "statements.txt" && title === "settings profiles" && globalThis.navigator) {
				t.mock.getter(globalThis.navigator, "hardwareConcurrency", () => 4);
			}
			assert.equal(await replay(new Server(), lines), lines.join("\n"));
		});
	}
}
