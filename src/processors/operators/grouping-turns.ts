import type { Chunk } from "../chunk.ts";

/** Where the chunks of one grouping set come from. */
export interface Turn {
	readonly source: AsyncIterator<Chunk, void>;
	readonly hasKeys: boolean;
	/** Whether its groups are split into buckets, and whether some of them were on the disk. */
	readonly isSplit: boolean;
	readonly isOnDisk: boolean;
}

type Started = Turn & { readonly chunks: Chunk[] };

/**
 * The first round, if no groups are split: if a set has more than one chunk, the last set begins, if it has keys. A set without keys comes
 * at the end.
 */
function orderOfWhole(all: readonly Started[]): Started[] {
	const last = all.at(-1)!;
	const isFirst = (turn: Started): boolean => turn === last && turn.hasKeys && all.some(({ chunks }) => chunks.length > 1);
	return [...all.filter(isFirst), ...all.filter((turn) => turn.hasKeys && !isFirst(turn)), ...all.filter(({ hasKeys }) => !hasKeys)];
}

/** The first round, if groups are split: first come the other sets. After more than one block, the last set begins. */
function orderOfSplit(all: readonly Started[], hasManyBlocks: boolean): Started[] {
	const last = all.at(-1)!;
	const areOnDisk = all.some(({ isOnDisk }) => isOnDisk);
	const isFirst = (turn: Started): boolean => turn === last && turn.isSplit && hasManyBlocks;
	const others = all.filter(({ isSplit, hasKeys }) => !isSplit && hasKeys);
	if (!hasManyBlocks && !areOnDisk) return [...others, ...all.filter((turn) => !others.includes(turn))];
	const withoutKeys = all.filter(({ hasKeys }) => !hasKeys);
	const first = all.filter(isFirst);
	const split = all.filter((turn) => turn.isSplit && !isFirst(turn));
	return areOnDisk ? [...others, ...withoutKeys, ...first, ...split] : [...others, ...first, ...withoutKeys, ...split];
}

/** Chunks of several grouping sets in the order in which a single thread of Proton takes them. */
export async function* takeTurns(turns: readonly Turn[], hasManyBlocks: boolean): AsyncGenerator<Chunk, void> {
	const all: Started[] = [];
	for (const turn of turns) {
		const chunks = [await turn.source.next(), await turn.source.next()].flatMap(({ value }) => value ?? []);
		all.push({ ...turn, chunks });
	}
	const areSplit = all.some(({ isSplit }) => isSplit);
	const queue = (areSplit ? orderOfSplit(all, hasManyBlocks) : orderOfWhole(all)).filter(({ chunks }) => chunks.length > 0);
	// the first that has more to give comes twice in a row, and a set without keys lets one turn go by if it is the first of all sets
	let comesTwice = !areSplit;
	let waits = !areSplit && !all[0]!.hasKeys;
	for (let turn = queue.shift(); turn; turn = queue.shift()) {
		if (waits && turn === all[0]) {
			waits = false;
			queue.splice(1, 0, turn);
			continue;
		}
		const { source, chunks } = turn;
		yield chunks.shift()!;
		if (chunks.length === 0) continue;
		const { value } = await source.next();
		if (value) chunks.push(value);
		if (comesTwice) queue.unshift(turn);
		else queue.push(turn);
		comesTwice = false;
	}
}
