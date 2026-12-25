import { crc32 } from "../../common/hash/crc.ts";
import { seededMurmurHash2 } from "../../common/hash/murmur.ts";

/** Chooses the partition of a message by its key, as librdkafka does. */
export type Partitioner = (key: Uint8Array | undefined, partitions: number) => number;

const javaSeed = 0x9747b28c;

function fnv1a(key: Uint8Array): number {
	let hash = 0x811c9dc5 | 0;
	for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key[i]!, 0x01000193);
	return Math.abs(hash);
}

const none = new Uint8Array();
const byCrc: Partitioner = (key = none, partitions) => crc32(key) % partitions;
const byMurmur: Partitioner = (key = none, partitions) => (seededMurmurHash2(javaSeed, key, 0, key.length) & 0x7fffffff) % partitions;
const byFnv: Partitioner = (key = none, partitions) => fnv1a(key) % partitions;

/** Stays with one partition for a while, so that batches get larger. */
function sticky(linger: number): Partitioner {
	let [partition, until] = [-1, 0];
	return (_, partitions) => {
		const now = Date.now();
		if (partition < 0 || partition >= partitions || now >= until) {
			partition = Math.floor(Math.random() * partitions);
			until = now + linger;
		}
		return partition;
	};
}

/** `linger` is for how many milliseconds messages without a key go to the same partition. */
export function partitionerFor(name: string, linger: number): Partitioner {
	const random = sticky(linger);
	const randomWithoutKey =
		(byKey: Partitioner): Partitioner =>
		(key, partitions) =>
			(key ? byKey : random)(key, partitions);
	switch (name) {
		case "random":
			return random;
		case "consistent":
			return byCrc;
		case "murmur2":
			return byMurmur;
		case "murmur2_random":
			return randomWithoutKey(byMurmur);
		case "fnv1a":
			return byFnv;
		case "fnv1a_random":
			return randomWithoutKey(byFnv);
		default:
			return (key, partitions) => (key && key.length > 0 ? byCrc : random)(key, partitions);
	}
}
