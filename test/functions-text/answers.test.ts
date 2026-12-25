import assert from "node:assert/strict";
import { test } from "node:test";
import { readAnswers } from "../../conformance/answers.ts";
import { expressions } from "../../conformance/functions-text-expressions.ts";

// The files are made by conformance/functions-text-answers.ts, with the answers of a real Proton.
for (const subject of Object.keys(expressions)) {
	test(`${subject} as in Proton`, async () => {
		const { wanted, given } = await readAnswers("functions-text", subject);
		assert.deepEqual(given, wanted);
	});
}
