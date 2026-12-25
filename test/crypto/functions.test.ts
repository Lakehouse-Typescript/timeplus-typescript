import assert from "node:assert/strict";
import { test } from "node:test";
import { ColumnConst } from "../../src/columns/index.ts";
import { argument, callFunction } from "../../src/functions/core/define.ts";
import type { FunctionContext } from "../../src/functions/function.ts";
import "../../src/functions/hashing/index.ts";
import { types } from "../../src/types/index.ts";

function run(name: string, ...texts: string[]): string | null {
	const args = texts.map((text, i) => {
		const column = types.string.columnOf([text]);
		return argument(types.string, i === 0 ? new ColumnConst(column, 1) : column);
	});
	return callFunction(name, args, 1, {} as FunctionContext).column.get(0) as string | null;
}

const hex = (text: string | null) => Buffer.from(text!, "latin1").toString("hex").toUpperCase();
const key = "k".repeat(16);

test("encrypted as Proton does it", () => {
	const iv = "i".repeat(16);
	assert.equal(hex(run("encrypt", "aes-256-cbc", "hello", key + key, iv)), "691C9738822127306187E06D85F16CB7");
	const secret = run("encrypt", "aes-128-gcm", "hello", key, "iv", "more")!;
	assert.equal(hex(secret), "DD00AB841D1C89977FAFE45151A13A566C7A701819");
	assert.equal(run("decrypt", "aes-128-gcm", secret, key, "iv", "more"), "hello");
	assert.equal(run("try_decrypt", "aes-128-gcm", secret, key, "iv", "less"), null);
	assert.throws(() => run("decrypt", "aes-128-gcm", secret, key, "iv"), /Failed to decrypt. OpenSSL error code: 0/);
	assert.equal(hex(run("aes_encrypt_mysql", "aes-192-cfb8", "hello", "key ".repeat(10), "i".repeat(20))), "30DA36E0A9");
	assert.equal(hex(run("encrypt", "aes-128-cbc-hmac-sha1", "t".repeat(16), key)), "8637521075FA3822DCF7959D965E16CE");
});

test("wrong arguments of ciphers", () => {
	assert.throws(() => run("encrypt", "aes-128-nothing", "", key), /^DbError: Invalid mode: aes-128-nothing$/);
	assert.throws(() => run("aes_encrypt_mysql", "aes-128-gcm", "", key), /Unsupported cipher mode/);
	assert.throws(() => run("encrypt", "aes-128-ecb", "", "short"), /Invalid key size: 5 expected 16/);
	assert.throws(
		() => run("encrypt", "aes-128-ecb"),
		/for function encrypt provided 1 \(string\), expected 3 to 5 \('mode' : encryption mode string, 'input' : plaintext,/,
	);
});
