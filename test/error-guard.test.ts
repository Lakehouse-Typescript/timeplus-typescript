import { DbError } from "../src/common/errors.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TimeplusError, isTimeplusError } from "../src/error-catalog.ts";
import { isTimeplusError as fromRoot } from "../src/index.ts";

test("isTimeplusError matches the public class and code", () => {
	assert.equal(fromRoot, isTimeplusError);
	const error: unknown = new TimeplusError(new DbError("UNKNOWN_STREAM", "Missing"));
	assert.ok(isTimeplusError(error));
	assert.ok(isTimeplusError(error, 60));
	assert.ok(isTimeplusError(error, -1, 60));
	assert.equal(isTimeplusError(error, -1), false);
	assert.equal(isTimeplusError({ code: 60 }), false);
	assert.equal(isTimeplusError(null), false);
});
