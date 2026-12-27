import assert from "node:assert/strict";
import { test } from "node:test";
import { TimeplusError } from "../src/index.ts";
import { TimeplusError as CatalogError } from "../src/error-catalog.ts";

test("the error entry point preserves TimeplusError identity", () => {
	assert.equal(CatalogError, TimeplusError);
});
