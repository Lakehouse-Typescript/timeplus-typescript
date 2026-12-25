import assert from "node:assert/strict";
import { test } from "node:test";
import "../../src/functions/misc/index.ts";
import { encodeUtf8 } from "../../src/common/bstr.ts";
import { Settings } from "../../src/common/settings.ts";
import { argument, callFunction } from "../../src/functions/core/define.ts";
import type { FunctionContext } from "../../src/functions/function.ts";
import { parseDomainList } from "../../src/functions/misc/domain-lists.ts";
import { types } from "../../src/types/index.ts";

const domainLists = new Map([["mine", parseDomainList("// a comment\ncom\n*.ck\n!www.ck  \n\ndeep.name.org\n")]]);
const context: FunctionContext = {
	settings: new Settings(),
	queryStart: 0n,
	timeZone: "UTC",
	currentDatabase: "default",
	currentUser: "proton",
	queryId: "query",
	storage: new Map(),
	services: { server: { domainLists } },
};
const call = (name: string, ...texts: string[]) =>
	callFunction(
		name,
		texts.map((text) => argument(types.string, types.string.constant(encodeUtf8(text), 1))),
		1,
		context,
	).column.get(0);

test("lists of domains from the configuration", () => {
	for (const [link, wanted] of [
		["http://www.a.b.com/x", "b.com"],
		["http://x.y.z.ck/", "y.z.ck"],
		["http://a.www.ck/", "www.ck"],
		["http://a.b.deep.name.org:80/", "b.deep.name.org"],
		["http://a.b.unknown/", "b.unknown"],
	] as const) {
		assert.equal(call("cut_to_first_significant_subdomain_custom", link, "mine"), wanted, link);
	}
	assert.equal(call("first_significant_subdomain_custom", "http://www.a.b.com/x", "mine"), "b");
	assert.throws(() => call("first_significant_subdomain_custom", "a.b", "other"), /TLD list other does not exist/);
});

test("bytes above 127 get two digits each", () => {
	assert.equal(call("encode_url_component", "é/"), "%C3%A9%2F");
	assert.equal(call("decode_url_component", "%C3%A9%2F"), encodeUtf8("é/"));
	assert.equal(call("first_significant_subdomain", "http://公司.cn"), encodeUtf8("公司"));
});
