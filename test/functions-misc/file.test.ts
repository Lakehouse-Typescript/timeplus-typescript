import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import "../../src/functions/misc/index.ts";
import { Settings } from "../../src/common/settings.ts";
import { argument, callFunction } from "../../src/functions/core/define.ts";
import type { FunctionContext } from "../../src/functions/function.ts";
import { types } from "../../src/types/index.ts";

test("file reads only what is in its folder", () => {
	const outer = mkdtempSync(join(tmpdir(), "file-"));
	const folder = join(outer, "files");
	const context: FunctionContext = {
		settings: new Settings(),
		queryStart: 0n,
		timeZone: "UTC",
		currentDatabase: "default",
		currentUser: "proton",
		queryId: "query",
		storage: new Map(),
		services: { server: { userFilesPath: `${outer}/` } },
	};
	const read = (path: string, instead?: string) => {
		const texts = instead === undefined ? [path] : [path, instead];
		const args = texts.map((text) => argument(types.string, types.string.constant(text, 1)));
		return callFunction("file", args, 1, context).column.get(0);
	};
	try {
		writeFileSync(folder, "a\0\xff", "latin1");
		assert.equal(read("files"), "a\0\xff");
		assert.equal(read("x/../files"), "a\0\xff");
		assert.equal(read(folder), "a\0\xff");
		assert.equal(read("nothing", "instead"), "instead");
		assert.throws(() => read("nothing"), /^DbError: Cannot open file .*\/nothing, errno: 2, strerror: No such file or directory/);
		assert.throws(() => read("."), /^DbError: Cannot read from file: .*, errno: 21, strerror: Is a directory/);
		for (const path of ["../other", "/etc/passwd", `${outer}2/a`]) assert.throws(() => read(path), /File is not inside/);
	} finally {
		rmSync(outer, { recursive: true });
	}
});
