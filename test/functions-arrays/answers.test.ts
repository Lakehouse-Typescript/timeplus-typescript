import assert from "node:assert/strict";
import { test } from "node:test";
import { readAnswers } from "../../conformance/answers.ts";
import { expressions } from "../../conformance/functions-arrays-expressions.ts";

// The files are made by conformance/functions-arrays-answers.ts, with the answers of a real Proton.
for (const subject of Object.keys(expressions)) {
	test(`${subject} as in Proton`, async () => {
		const { wanted, given } = await readAnswers("functions-arrays", subject);
		assert.deepEqual(given, wanted);
	});
}
