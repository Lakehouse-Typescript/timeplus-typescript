import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { Machine } from "../../src/storage/system/machine.ts";

test("numbers about the machine and the process", { skip: !existsSync("/proc/stat") }, () => {
	const machine = new Machine();
	const list = machine.measures();
	const values = new Map(list.map(({ name, value }) => [name, value]));
	assert.equal(values.size, list.length);
	for (const { name, value, description } of list)
		assert.ok(Number.isFinite(value) && value >= 0 && description !== "", `${name}: ${value}`);
	const processors = [...values.keys()].filter((name) => /^OSUserTimeCPU\d+$/.test(name)).length;
	assert.ok(processors > 0);
	const times = ["OSUserTime", "OSNiceTime", "OSSystemTime", "OSIdleTime", "OSIOWaitTime", "OSIrqTime", "OSSoftIrqTime", "OSStealTime"];
	const all = times.reduce((sum, name) => sum + values.get(name)!, 0);
	// Before the first round there is the time since the start, in which each processor did one thing or another.
	assert.ok(all > processors * 0.8 && all < processors * 1.2, `${all} of ${processors}`);
	assert.ok(values.get("MemoryResident")! <= values.get("MemoryResidentMax")!);
	assert.ok(values.get("OSMemoryTotal")! > values.get("MemoryResident")!);
	// Whoever asks at once gets the same numbers.
	assert.equal(machine.measures(), list);
});
