/** Functions that give keys a bucket so that few keys move when the number of buckets changes. */
import { ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { jumpConsistentHash, kostikConsistentHash } from "../../common/hash/index.ts";
import { type DataType, IntegerType, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import { constantValue, type FunctionDefinition, illegalType } from "../function.ts";
import { isWhole, wordsWithSign } from "./texts.ts";

interface ConsistentHash {
	readonly name: string;
	readonly aliases?: readonly string[];
	readonly resultType: DataType;
	readonly maxBuckets: number;
	readonly bucketOf: (low: number, high: number, buckets: number) => number;
}

const hashes: readonly ConsistentHash[] = [
	{ name: "jump_consistent_hash", resultType: types.int32, maxBuckets: 2 ** 31 - 1, bucketOf: jumpConsistentHash },
	{
		name: "kostik_consistent_hash",
		aliases: ["yandex_consistent_hash"],
		resultType: types.uint16,
		maxBuckets: 32768,
		bucketOf: kostikConsistentHash,
	},
];

function define({ name, aliases, resultType, maxBuckets, bucketOf }: ConsistentHash): FunctionDefinition {
	const wrong = (message: string): never => {
		throw new DbError("BAD_ARGUMENTS", message);
	};
	const second = `The second argument of function ${name} (number of buckets) must be`;
	return {
		name,
		...(aliases && { aliases }),
		arity: 2,
		constantArguments: [1],
		dynamicResult: resultType,
		returnType([key, buckets]) {
			if (!isWhole(key!.type) && key!.type.id !== "ipv4") illegalType({ name }, key!.type, "the first argument");
			if (key!.type instanceof IntegerType && key!.type.bits > 64) {
				wrong(`Function ${name} accepts 64-bit integers at most, got ${key!.type.name}`);
			}
			if (!isWhole(buckets!.type)) illegalType({ name }, buckets!.type, "the second argument");
			return resultType;
		},
		execute([key, buckets]) {
			const count = constantValue(buckets);
			if (count === undefined) wrong(`${second} constant`);
			if (typeof count === "bigint" && (buckets!.type as IntegerType).bits > 64) {
				const { signed, bits } = buckets!.type as IntegerType;
				illegalType({ name }, { name: `${signed ? "int" : "uint"}${bits}` } as DataType, "the second argument");
			}
			if (Number(count) <= 0) wrong(`${second} positive number`);
			if (Number(count) > maxBuckets) {
				wrong(`The value of the second argument of function ${name} (number of buckets) must not be greater than ${maxBuckets}`);
			}
			const words = wordsWithSign(dataOf(key!.column) as ColumnVector);
			const result = resultType === types.int32 ? new Int32Array(words.length / 2) : new Uint16Array(words.length / 2);
			for (let i = 0; i < result.length; i++) result[i] = bucketOf(words[2 * i]!, words[2 * i + 1]!, Number(count));
			return new ColumnVector(resultType === types.int32 ? "i32" : "u16", result);
		},
	};
}

register(...hashes.map(define));
