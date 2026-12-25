import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { settingsList } from "../../src/common/settings-list.ts";
import {
	configurableStreamSettings,
	mergeTreeSettings,
	streamSettings as ownStreamSettings,
} from "../../src/storage/mergetree/settings-list.ts";
import { serverSettings as knownServerSettings } from "../../src/storage/system/lists.ts";
import { type NamesByReason, querySettings, serverSettings, streamSettings } from "./without-effect.ts";

const source = join(import.meta.dirname, "../../src");

/** Files that only list names. */
const lists = new Set([
	"common/event-names.ts",
	"common/settings-list.ts",
	"server/http/play-page.ts",
	"server/wire/wire-settings.ts",
	"storage/mergetree/settings-list.ts",
	"storage/storage-settings.ts",
	"storage/system/lists.ts",
	"storage/system/settings.ts",
]);

/** Names in quotes, and those that a file puts together from a template and its other names. */
function usedNames(): ReadonlySet<string> {
	const used = new Set<string>();
	for (const file of readdirSync(source, { recursive: true, encoding: "utf8" })) {
		if (!file.endsWith(".ts") || lists.has(file)) continue;
		const text = readFileSync(join(source, file), "utf8");
		const names = new Set(Array.from(text.matchAll(/["'`]([a-z_0-9]+)["'`]/g), ([, name]) => name!));
		for (const [, words] of text.matchAll(/"([a-z0-9_ ]+)"\s*\.split\(" "\)/g)) for (const word of words!.split(" ")) names.add(word);
		for (const name of names) used.add(name);
		for (const [, before = "", after = ""] of text.matchAll(/`([a-z0-9_]*)\$\{[^}]*\}([a-z0-9_]*)`/g)) {
			if (before.length + after.length > 2) for (const name of names) used.add(before + name + after);
		}
	}
	return used;
}

const used = usedNames();
const streamNames = [...mergeTreeSettings, ...ownStreamSettings, ...configurableStreamSettings].map(([name]) => name);

const kinds: readonly (readonly [kind: string, names: readonly string[], withoutEffect: NamesByReason])[] = [
	["queries", settingsList.map(([name]) => name), querySettings],
	["streams", streamNames, streamSettings],
	["the server", knownServerSettings.map(([name]) => name), serverSettings],
];

for (const [kind, names, withoutEffect] of kinds) {
	test(`settings of ${kind} have an effect or a reason to have none`, () => {
		const known = new Set(names);
		const listed = Object.values(withoutEffect).flat();
		assert.equal(new Set(listed).size, listed.length, "A name stands in the list twice");
		const unknown = listed.filter((name) => !known.has(name));
		assert.deepEqual(unknown, [], "There are no such settings");
		const built = listed.filter((name) => used.has(name));
		assert.deepEqual(built, [], "These are used in src: take them off test/settings/without-effect.ts");
		const forgotten = [...known].filter((name) => !used.has(name) && !listed.includes(name));
		assert.deepEqual(forgotten, [], "These do nothing: use them, or say why not in test/settings/without-effect.ts");
	});
}
