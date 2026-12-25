import assert from "node:assert/strict";
import { test } from "node:test";
import { ByteWriter } from "../../src/common/bytes.ts";
import { BlockCompressor, transformAll } from "../../src/common/compression/index.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { readState } from "../../src/streaming/checkpoints/state-file.ts";
import { QueryFolder } from "../../src/streaming/checkpoints/store.ts";

const words = 1 << 20;

test("large states are written and read piece by piece", async () => {
	const files = new MemoryFiles();
	const folder = new QueryFolder(files, "checkpoint/q", "q");
	const round = folder.begin(1);
	const longest: number[] = [];
	await round.saveInSteps(3, 7, function* (output) {
		for (let part = 0; part < 7; part++) {
			yield true;
			for (let i = 0; i < words; i++) {
				if (i % 4096 === 0) yield undefined;
				output.u32(part * words + i);
			}
			longest.push(output.length);
		}
	});
	round.save(4, 1, (output) => output.string("small"));
	await round.written();
	round.commit();
	// Two parts of 4 MB are enough for a piece.
	assert.deepEqual(
		longest.map((bytes) => bytes / 4 / words),
		[1, 2, 1, 2, 1, 2, 1],
	);

	const states = folder.load(folder.last!);
	states.load(3, (input, version) => {
		assert.equal(version, 7);
		for (let part = 0; part < 7; part++) {
			input.turnOver();
			assert.equal(input.end, (part < 6 ? 2 : 1) * 4 * words);
			for (let i = 0; i < words; i++) if (input.u32() !== part * words + i) assert.fail(`word ${i} of part ${part}`);
		}
		assert.ok(input.atEnd);
	});
	states.load(4, (input) => assert.equal(input.string(), "small"));
	assert.throws(() => states.load(5, () => {}), { codeName: "CHECKPOINT_DOESNT_EXIST" });
});

test("states of a format without pieces can still be read", () => {
	const files = new MemoryFiles();
	const state = new ByteWriter();
	state.string("old");
	files.write("1.ckpt", Uint8Array.of(1, 5, ...transformAll(new BlockCompressor(), state.view())));
	readState(files, "1.ckpt", (input, version) => {
		input.turnOver();
		assert.deepEqual([version, input.string(), input.atEnd], [5, "old", true]);
	});
	files.write("2.ckpt", Uint8Array.of(9, 1));
	assert.throws(() => readState(files, "2.ckpt", () => {}), { message: "Unknown format 9 of the checkpoint file 2.ckpt" });
});
