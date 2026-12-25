import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeUtf8 } from "../../src/common/bstr.ts";
import { StreamClient } from "../stream/client.ts";

const joining = `
    (Expression)
    ExpressionTransform
      (ReadFromStorageShard)
      StreamingStoreSource 0 → 1
      Description: stream=default.a,shard=0
    (Expression)
    ExpressionTransform
      (ReadFromStorageShard)
      StreamingStoreSource 0 → 1
      Description: stream=default.b,shard=0`;

test("steps and processors have the names that Proton gives them", async () => {
	const client = await StreamClient.start();
	for (const name of ["a", "b"]) assert.equal(await client.run(`create stream ${name} (k int32, t string)`), "");
	const query = "select a.k, a.t, b.t from a join b on a.k = b.k";
	const pipeline = async (sql: string): Promise<string> => decodeUtf8(await client.run(`explain pipeline ${sql}`));
	const [memory, hybrid, aligned] = [
		await pipeline(query),
		await pipeline(`${query} settings default_hash_join='hybrid'`),
		await pipeline(`${query} and lag_behind(10ms)`),
	];
	assert.equal(memory, `(Expression)\nExpressionTransform\n  (MemoryHashJoin)\n  StreamingJoinTransform 2 → 1${joining}`);
	assert.equal(hybrid, `(Expression)\nExpressionTransform\n  (HybridHashJoin)\n  HybridStreamingJoinTransform 2 → 1${joining}`);
	assert.equal(aligned, `(Expression)\nExpressionTransform\n  (MemoryHashJoin)\n  StreamingJoinTransformWithAlignment 2 → 1${joining}`);
	const plan = await client.run(`explain ${query} settings join_algorithm='parallel_hash', default_hash_join='hybrid', max_threads=4`);
	assert.match(plan, /\n {2}ConcurrentHybridHashJoin \(JOIN FillRightFirst\)\n/);
	const table = "select a.k, a.t, b.t from a join table(b) as b on a.k = b.k settings default_hash_join='hybrid'";
	assert.match(await pipeline(table), / {2}\(Join\)\n {2}JoiningTransform 2 → 1\n.*FillingRightJoinSide\(Hybrid\)\n/s);
	assert.match(await client.run(`explain actions=1 ${table}`), /\n {2}Algorithm: HybridHashJoin\n/);
	const cross = await client.run("explain actions=1 select a.t, b.t from a cross join b");
	assert.match(cross, /\n {2}FilledJoin \(JOIN\)\n {2}Type: CROSS\n {2}Strictness: UNSPECIFIED\n {2}Algorithm: DirectCrossJoin\n/);
	await client.engine.stop();
});
