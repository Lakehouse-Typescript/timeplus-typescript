import assert from "node:assert/strict";
import { test } from "node:test";
import { errorText } from "../../src/server/error-text.ts";
import { HttpError, networkError } from "../../src/storage/http.ts";

test("the answer of another server that tells of a failure has a class of its own, also when it comes up again", () => {
	const error = new HttpError("http://a/b", new Response(null, { status: 404, statusText: "Not Found" }), new TextEncoder().encode("no"));
	const text =
		"Code: 86. DB::HTTPException: Received error from remote server http://a/b. HTTP status code: 404 'Not Found', " +
		"body length: 2 bytes, body: 'no'. (RECEIVED_ERROR_FROM_REMOTE_IO_SERVER) (version 3.0.33)";
	assert.equal(errorText(error), text);
	assert.equal(errorText(error.copy()), text);
});

test("a page that gets no answer from a server is told what may be in the way, without what is secret in the address", () => {
	const { message } = networkError(new TypeError("Failed to fetch"), "https://me:secret@example.com/a.csv?key=secret");
	assert.match(message, /Failed to fetch: no answer from https:\/\/example\.com that this page may read\. .*CORS.*connect-src/);
	assert.doesNotMatch(message, /secret/);
});
