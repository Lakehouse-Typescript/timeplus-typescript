import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../src/server/config/load.ts";
import { Configuration } from "../../src/server/config/node.ts";
import { parseXml } from "../../src/server/config/xml.ts";
import { parseYaml } from "../../src/server/config/yaml.ts";

test("a configuration in YAML has the elements that the same one in XML has", () => {
	const xml = parseXml(
		`<?xml version="1.0"?><proton><!-- c --><a>1 &amp; 2</a><list>x</list><list>y</list><m k="v"><n>3</n></m><e/></proton>`,
	);
	const yaml = parseYaml(`a: '1 & 2'  # c\nlist:\n  - x\n  - y\nm:\n  '@k': v\n  n: 3\ne:\n`);
	assert.deepEqual(yaml, xml);
});

test("texts of several lines, flow style and references in YAML", () => {
	const config = new Configuration(
		parseYaml("engine: |-\n    engine Stream\n         order by x\nf: {a: [1, 2], b: 'q'}\nbase: &b\n  p: 1\nother:\n  <<: *b\n  q: 2\n"),
	);
	assert.equal(config.get("engine"), "engine Stream\n     order by x");
	assert.deepEqual(config.list("f", "a"), ["1", "2"]);
	assert.equal(config.get("other.p"), "1");
	assert.equal(config.get("other.q"), "2");
});

test("files beside a configuration change it, and values come from the environment", () => {
	const folder = mkdtempSync(join(tmpdir(), "timeplus-config-"));
	try {
		mkdirSync(join(folder, "config.d"));
		writeFileSync(join(folder, "config.xml"), "<proton><a>1</a><b><c>2</c><d>3</d></b><r><x>1</x></r><p from_env='SRV_PORT'/></proton>");
		writeFileSync(join(folder, "config.d", "more.yaml"), "a: 5\nb:\n  c:\n    '@remove': 1\nr:\n  '@replace': 1\n  y: 2\n");
		const config = new Configuration(loadConfig(join(folder, "config.xml"), undefined, { SRV_PORT: "77" }), new Map([["z.port", "9"]]));
		assert.deepEqual(
			["a", "b.c", "b.d", "r.x", "r.y", "p", "z.port"].map((path) => config.get(path)),
			["5", undefined, "3", undefined, "2", "77", "9"],
		);
	} finally {
		rmSync(folder, { recursive: true });
	}
});
