import assert from "node:assert/strict";
import { after, test } from "node:test";
import { assembleKernels } from "../../scripts/generate-kernels.ts";
import { type Column, ColumnString, ColumnVector } from "../../src/columns/index.ts";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { lz4Bound, lz4CompressHighInto, lz4CompressInto, lz4Decode, lz4DecompressInto } from "../../src/common/compression/lz4.ts";
import { cityHash64, cityHash128Into } from "../../src/common/hash/city.ts";
import { intHash32Column, intHash64Column } from "../../src/common/hash/int.ts";
import { kernels, useKernels } from "../../src/common/kernels/index.ts";
import { module } from "../../src/common/kernels/module.ts";
import { getFunction } from "../../src/functions/core/define.ts";
import type { Argument, FunctionContext } from "../../src/functions/function.ts";
import "../../src/functions/text/concat.ts";
import { getSerialization } from "../../src/serialization/index.ts";
import { integerTexts } from "../../src/serialization/integer-texts.ts";
import type { BulkReadOptions, BulkWriteOptions } from "../../src/serialization/serialization.ts";
import { types } from "../../src/types/index.ts";

let seed = 1;
/** A whole number below `end`. */
function random(end: number): number {
	seed = (Math.imul(seed, 1103515245) + 12345) | 0;
	return ((seed >>> 8) * end) >>> 24;
}

/** Bytes that repeat now and then, some of them from very near, so that all ways to copy them are used. */
function randomBytes(size: number): Uint8Array {
	const bytes = new Uint8Array(size);
	for (let at = 0; at < size; ) {
		const length = Math.min(1 + random(random(4) === 0 ? 400 : 24), size - at);
		const distance = 1 + random(random(2) === 0 ? 20 : 5000);
		const repeats = distance <= at && random(3) > 0;
		for (let i = 0; i < length; i++, at++) bytes[at] = repeats ? bytes[at - distance]! : random(256);
	}
	return bytes;
}

after(() => useKernels(true));

test("the module is made from its source", () => {
	assert.equal(module, Buffer.from(assembleKernels()).toString("base64"), "run scripts/generate-kernels.ts");
	assert.ok(kernels(), "WebAssembly can be used here");
});

test("LZ4 blocks are decompressed as without kernels, broken ones too", () => {
	let refused = 0;
	for (let round = 0; round < 1500; round++) {
		const data = randomBytes(round % 50 === 0 ? 200_000 : 256 + random(6000));
		const packed = new Uint8Array(lz4Bound(data.length) + 7);
		const end = lz4CompressInto(data, 0, data.length, packed, 7);
		const isBroken = round % 3 === 0;
		if (isBroken) for (let i = random(3); i >= 0; i--) packed[7 + random(Math.min(end - 7, 1 << 20))] = random(256);
		const limit = data.length + (round % 7 === 0 ? random(9) - 4 : 0);

		const expected = new Uint8Array(limit + 10);
		const fits = lz4Decode(packed, 7, end, expected, 5, 5 + limit, 5) === 5 + limit;
		const found = new Uint8Array(limit + 10);
		assert.equal(lz4DecompressInto(packed, 7, end, found, 5, 5 + limit), fits);
		if (!fits) refused++;
		else assert.deepEqual(found.subarray(5, 5 + limit), expected.subarray(5, 5 + limit));
		if (!isBroken && limit === data.length) assert.deepEqual(found.subarray(5, 5 + limit), data);
		assert.deepEqual([...found.subarray(5 + limit)], [0, 0, 0, 0, 0], "nothing is written behind the block");
	}
	assert.ok(refused > 100, `${refused} blocks are refused`);
});

test("LZ4 blocks have the same bytes as without kernels", () => {
	const sizes = [256, 257, 300, 65_535, 65_546, 65_547, 65_548, 200_000, 1 << 20, ...Array.from({ length: 700 }, () => 256 + random(9000))];
	for (const [round, size] of sizes.entries()) {
		const data = round % 25 === 0 ? new Uint8Array(size).fill(round) : randomBytes(size + 3).subarray(round % 4);
		const start = round % 3;
		const pack = (): Uint8Array[] => {
			const out = new Uint8Array(lz4Bound(data.length) + 9);
			const quick = out.slice(0, lz4CompressInto(data, start, data.length, out, 9));
			// More attempts would take long without the kernel.
			return [quick, out.slice(0, lz4CompressHighInto(data, start, data.length, out, 9, 1 + (round % 6)))];
		};
		useKernels(true);
		const quick = pack();
		useKernels(false);
		assert.deepEqual(quick, pack(), `size ${size}`);
	}
	useKernels(true);
});

test("checksums are the same as without kernels", () => {
	const bytes = randomBytes(300_000);
	const sizes = [
		...Array.from({ length: 1500 }, (_, i) => i),
		65_535,
		65_536,
		65_680,
		65_681,
		131_072 + 144,
		131_073 + 144,
		262_144,
		299_990,
	];
	const sums = (): string[] =>
		sizes.map((size, i) => {
			const words = new Int32Array(4);
			const start = i % 10;
			cityHash128Into(bytes, start, start + size, words, 0);
			return `${size}: ${words.join()} ${cityHash64(bytes.subarray(start, start + size))}`;
		});
	const quick = sums();
	useKernels(false);
	assert.equal(kernels(), undefined);
	assert.deepEqual(quick, sums());
	useKernels(true);
});

test("columns of texts are read as without kernels", () => {
	const texts = getSerialization(types.string);
	const read = (bytes: Uint8Array, start: number, rows: number): unknown => {
		const input = new ByteReader(bytes);
		input.position = start;
		try {
			const { chars, offsets } = texts.readBulk(rows, [], { stream: () => input } as unknown as BulkReadOptions, undefined) as ColumnString;
			return { chars: Buffer.from(chars).toString("latin1"), offsets: [...offsets], position: input.position };
		} catch (error) {
			return (error as Error).message;
		}
	};
	let failed = 0;
	for (let round = 0; round < 400; round++) {
		const rows = random(round % 20 === 0 ? 70_000 : 700);
		const longest = [1, 12, 40, 300][random(4)]!;
		const output = new ByteWriter();
		for (let row = 0; row < rows; row++) {
			const text = randomBytes(round % 9 === 0 && random(300) === 0 ? random(200_000) : random(longest));
			output.varUInt(text.length);
			output.append(text);
		}
		// some inputs end in the middle of a text, others go on behind the last one
		const bytes = output.view().slice(0, round % 4 === 0 ? random(output.length + 1) : output.length);
		const wanted = Math.max(0, rows + (round % 3 === 0 ? 40 : -random(20)));
		useKernels(true);
		const quick = read(bytes, 0, wanted);
		useKernels(false);
		const slow = read(bytes, 0, wanted);
		assert.deepEqual(quick, slow, `round ${round}`);
		if (typeof slow === "string") failed++;
	}
	useKernels(true);
	assert.ok(failed > 20, `${failed} inputs are refused`);
});

test("texts are gathered as without kernels", () => {
	for (let round = 0; round < 200; round++) {
		const size = 1 + random(500);
		const all = ColumnString.of(
			Array.from({ length: size }, () => Buffer.from(randomBytes(random([1, 16, 40, 500][round % 4]!))).toString("latin1")),
		);
		const first = random(size);
		const column = round % 2 === 0 ? all : all.slice(first, size);
		const rows = Int32Array.from({ length: 64 + random(900) }, () => (random(9) === 0 ? -1 : random(column.size)));
		useKernels(true);
		const quick = column.gather(rows);
		useKernels(false);
		assert.deepEqual(quick, column.gather(rows), `round ${round}`);
	}
	useKernels(true);
});

test("columns of texts are written as without kernels", () => {
	const texts = getSerialization(types.string);
	for (let round = 0; round < 200; round++) {
		const size = 40 + random(600);
		const most = [2, 20, 130, 1000][round % 4]!;
		const long = (row: number) => (round % 50 === 1 && row === 30 ? 40_000 : random(most));
		const column = ColumnString.of(Array.from({ length: size }, (_, row) => Buffer.from(randomBytes(long(row))).toString("latin1")));
		const start = random(5);
		const count = size - start - random(3);
		const write = (use: boolean): Uint8Array => {
			useKernels(use);
			const output = new ByteWriter();
			output.varUInt(300);
			texts.writeBulk(column, start, start + count, [], { stream: () => output } as unknown as BulkWriteOptions, undefined);
			return output.view().slice();
		};
		assert.deepEqual(write(true), write(false), `round ${round}`);
	}
	useKernels(true);
});

test("texts are joined as without kernels", () => {
	const concat = getFunction("concat");
	const context = {} as FunctionContext;
	for (let round = 0; round < 200; round++) {
		const rows = 64 + random(500);
		const args = Array.from({ length: 2 + random(5) }, (): Argument => {
			const text = () => Buffer.from(randomBytes(random([2, 18, 200][random(3)]!))).toString("latin1");
			if (random(3) === 0) return { name: "", type: types.string, column: types.string.constant(text(), rows) };
			const skipped = random(3);
			const column = ColumnString.of(Array.from({ length: rows + skipped }, text)).slice(skipped, rows + skipped);
			return { name: "", type: types.string, column };
		});
		const join = (use: boolean): Column => {
			useKernels(use);
			return concat.execute(args, types.string, rows, context);
		};
		assert.deepEqual(join(true), join(false), `round ${round}`);
	}
	useKernels(true);
});

test("integers have the same texts as without kernels", () => {
	const edges = [0n, 1n, 2n ** 31n, 2n ** 32n, 2n ** 53n, 2n ** 63n - 1n, 2n ** 63n, 2n ** 64n - 1n];
	for (let power = 0n; power < 20n; power++) edges.push(10n ** power, 10n ** power - 1n, 10n ** power * 5n, 10n ** power + 1n);
	const kinds = ["u8", "u16", "u32", "u64", "i8", "i16", "i32", "i64"] as const;
	for (const kind of kinds) {
		const bits = Number(kind.slice(1));
		const isSigned = kind.startsWith("i");
		const wrap = (value: bigint) => (isSigned ? BigInt.asIntN(bits, value) : BigInt.asUintN(bits, value));
		for (const rows of [32, 1000, 40_000]) {
			const values = Array.from({ length: rows }, (_, row) => {
				const large = edges[row] ?? (BigInt(random(1 << 24)) * BigInt(random(1 << 24)) * BigInt(random(1 << 16))) >> BigInt(random(64));
				return wrap(row % 3 === 0 ? -large : large);
			});
			const column = ColumnVector.of(kind, bits === 64 ? values : values.map(Number));
			const texts = integerTexts(column, isSigned ? types[`int${bits as 64}`] : types[`uint${bits as 64}`])!;
			assert.equal(texts.size, rows);
			for (let row = 0; row < rows; row++) if (texts.get(row) !== String(values[row])) assert.equal(texts.get(row), String(values[row]));
		}
	}
	useKernels(false);
	assert.equal(integerTexts(ColumnVector.of("u8", new Array(100).fill(1)), types.uint8), undefined);
	useKernels(true);
});

test("hashes of integers are the same as without kernels", () => {
	for (const rows of [0, 31, 32, 1000, 40_000]) {
		const words = Int32Array.from({ length: 2 * rows }, () => (random(1 << 24) << 8) | random(256));
		const [small, large] = [intHash32Column(words, 5, -6), intHash64Column(words, undefined, -5, 6)];
		useKernels(false);
		assert.deepEqual(intHash32Column(words, 5, -6), small);
		assert.deepEqual(intHash64Column(words, undefined, -5, 6), large);
		useKernels(true);
	}
});

test("a large memory is given back when nothing needs it any more", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	useKernels(true);
	const large = 100 << 20;
	const held = () => kernels()!.run.memory.buffer.byteLength;
	kernels()!.bytes(large);
	t.mock.timers.tick(2000);
	kernels()!.bytes(large);
	t.mock.timers.tick(2000);
	assert.ok(held() >= large);
	kernels()!.bytes(1000);
	t.mock.timers.tick(2000);
	assert.ok(held() < 1 << 24);
	assert.ok(kernels()!.bytes(1 << 24).length >= 1 << 24);
});
