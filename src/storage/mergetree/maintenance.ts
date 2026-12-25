import { DbError, toDbError } from "../../common/errors.ts";
import { formatReadableSize } from "../../common/readable.ts";
import { randomUuid } from "../../common/uuid.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { nextTurn } from "../../processors/run.ts";
import type { Disk, Reservation } from "../disks/disk.ts";
import type { Files } from "../files.ts";
import type { MergeLimits, PartRange } from "./merge-select.ts";
import { expiredRows, oldCompression, selectExpired, selectParts } from "./merge-select.ts";
import { mergedName } from "./merge-task.ts";
import type { MutationQueue } from "./mutation-queue.ts";
import type { DataPart } from "./part.ts";
import { type MergeReason, newProgress, type PartEvent, type PartProgress } from "./part-log.ts";
import type { PartName } from "./part-name.ts";
import { moveRules } from "./part-places.ts";
import type { PartStore } from "./part-store.ts";
import { poolTasks } from "./pool.ts";
import { hasTtl, knowsAllTtl } from "./ttl.ts";
import { PartTtl } from "./ttl-info.ts";

/** Merges and mutations need more space than the parts that they read. */
const spaceToSelect = 2;
const spaceToReserve = 1.1;
/** Milliseconds of work before others have their turn. */
const turn = 10;

interface Pool {
	busy: number;
	ttlMerges: number;
	/** What runs in all tables. */
	readonly works: Set<PartWork>;
}

const pools = new WeakMap<object, Pool>();

/** Something that is done to parts now, as in `system.merges`. */
export interface PartWork {
	readonly name: PartName;
	readonly parts: readonly DataPart[];
	readonly isMutation: boolean;
	/** Milliseconds since 1970. */
	readonly started: number;
	readonly reason: MergeReason;
	readonly progress: PartProgress;
	/** Space for the new part. */
	readonly reservation: Reservation;
}

interface Selected {
	readonly parts: readonly DataPart[];
	/** Rows are removed or compressed in another way because of a `TTL`. */
	readonly mergeReason?: MergeReason;
}

/** Why there is nothing to merge. It counts as a success if everything is merged already. */
interface NothingSelected {
	readonly reason: string;
	readonly isMerged?: boolean;
}

export interface MergeOrder {
	/** One partition instead of whatever is best to merge. */
	readonly partition?: string | undefined;
	readonly final?: boolean;
	readonly aggressive?: boolean;
	/** Leaves only one of rows that are the same in these columns, or in all if there are none. */
	readonly deduplicateBy?: readonly string[] | undefined;
	readonly skipsMerged?: boolean;
	readonly context: QueryContext;
}

/** Changes a part as a mutation says. The table supplies it, since that needs to know about queries. */
export type MutatePart = (part: DataPart, name: PartName, progress: PartProgress, pause: () => void | Promise<void>) => Promise<DataPart>;

export interface MaintenanceOptions {
	readonly store: PartStore;
	readonly mutations: MutationQueue;
	/** Applies the waiting mutations up to the version in the name. */
	readonly mutate: MutatePart;
	/** Records of the log that need no longer be known, for the parts of a stream. */
	readonly committedSequence?: (() => number) | undefined;
}

/** Looks after the parts of a table: merges them, applies mutations and removes what is old. */
export class Maintenance {
	readonly #options: MaintenanceOptions;
	readonly #store: PartStore;
	readonly #mutations: MutationQueue;
	readonly #busy = new Set<DataPart>();
	readonly #works = new Set<PartWork>();
	readonly #dueToDelete = new Map<string, number>();
	readonly #dueToRecompress = new Map<string, number>();
	readonly #waiting = new Set<() => void>();
	/** How many have asked that nothing is merged. */
	#mergeStops = 0;
	#ttlStops = 0;
	#isRunning = false;
	#cancelTimer: (() => void) | undefined;
	#idleRounds = 0;
	#clearedTemporary = Date.now();
	#clearedParts = Date.now();

	constructor(options: MaintenanceOptions) {
		this.#options = options;
		this.#store = options.store;
		this.#mutations = options.mutations;
	}

	/** Merges and mutations that run now. */
	get works(): readonly PartWork[] {
		return [...this.#works];
	}

	isBusy = (part: DataPart): boolean => this.#busy.has(part);

	/** Keeps merges and mutations away from parts until the returned function is called. */
	hold(parts: readonly DataPart[]): () => void {
		for (const part of parts) this.#busy.add(part);
		return () => {
			for (const part of parts) this.#busy.delete(part);
			this.#notify();
			this.trigger();
		};
	}

	get #pool(): Pool {
		const { engine } = this.#store;
		let pool = pools.get(engine);
		if (!pool) pools.set(engine, (pool = { busy: 0, ttlMerges: 0, works: new Set() }));
		return pool;
	}

	start(): void {
		this.#isRunning = true;
		this.trigger();
	}

	/** Stops all work and waits until it has ended. */
	async stop(): Promise<void> {
		this.#isRunning = false;
		this.#cancelTimer?.();
		this.#cancelTimer = undefined;
		this.#mergeStops++;
		this.#notify();
		await this.#untilIdle();
	}

	/** Looks for work at once. */
	trigger(): void {
		this.#idleRounds = 0;
		this.#schedule(0);
	}

	#schedule(milliseconds: number): void {
		if (!this.#isRunning) return;
		this.#cancelTimer?.();
		this.#cancelTimer = this.#store.engine.background.schedule(() => this.#round(), milliseconds, this.#store.name);
	}

	/** Waits longer and longer if there is nothing to do. */
	#postpone(): void {
		const seconds = Math.min(600, 0.1 * 1.1 ** this.#idleRounds++) + Math.random();
		this.#schedule(seconds * 1000);
	}

	#notify(): void {
		const waiting = [...this.#waiting];
		this.#waiting.clear();
		for (const wake of waiting) wake();
	}

	/** Waits for the end of a merge or a mutation, whether it worked or not. */
	async #change(context?: QueryContext): Promise<void> {
		const signal = context?.abort.signal;
		// Timers of background work do not keep a program alive, but a query that waits for it has to.
		const hold = setInterval(() => {}, 60_000);
		await new Promise<void>((resolve) => {
			this.#waiting.add(resolve);
			signal?.addEventListener("abort", () => resolve(), { once: true });
		});
		clearInterval(hold);
		context?.checkCancelled();
	}

	async #untilIdle(): Promise<void> {
		while (this.#works.size > 0) await this.#change();
	}

	/** No merge or mutation runs until the returned function is called. */
	stopMerges(): () => void {
		this.#mergeStops++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#mergeStops--;
			this.trigger();
		};
	}

	/** Like {@link stopMerges}, and waits for those that run now. */
	async stopMergesAndWait(): Promise<() => void> {
		const release = this.stopMerges();
		await this.#untilIdle();
		return release;
	}

	/** No rows are removed because of a `TTL` until the returned function is called. */
	stopTtlMerges(): () => void {
		this.#ttlStops++;
		return () => {
			this.#ttlStops--;
			this.trigger();
		};
	}

	/** One look at the parts: starts one merge or mutation, or else cleans up. */
	#round(): void {
		if (!this.#isRunning) return;
		if (this.#mergeStops > 0) {
			this.#postpone();
			return;
		}
		const context = this.#store.backgroundContext();
		const selected = this.#select({ context });
		if ("parts" in selected) {
			this.#inBackground(this.#merge(selected, { context }));
			this.trigger();
			return;
		}
		const mutation = this.#selectMutation();
		if (mutation) {
			this.#inBackground(this.#mutate(mutation.part, mutation.name));
			this.trigger();
			return;
		}
		if (this.#mutations.list.length > 0) this.#notify();
		this.#cleanUp();
		this.#postpone();
	}

	#inBackground(work: Promise<void>): void {
		work.then(
			() => this.trigger(),
			(error) => {
				const failure = toDbError(error);
				if (failure.codeName !== "ABORTED") this.#store.log("error", failure.display());
				this.#postpone();
			},
		);
	}

	#cleanUp(): void {
		const store = this.#store;
		const { settings } = store.schema;
		const now = Date.now();
		if (now - this.#clearedTemporary >= settings.number("merge_tree_clear_old_temporary_directories_interval_seconds") * 1000) {
			this.#clearedTemporary = now;
			store.clearTemporary(settings.number("temporary_directories_lifetime"));
		}
		if (now - this.#clearedParts < settings.number("merge_tree_clear_old_parts_interval_seconds") * 1000) return;
		this.#clearedParts = now;
		store.clearOldParts();
		store.clearOldLogs();
		this.#mutations.clearDone(settings.number("finished_mutations_to_keep"));
		store.clearEmptyParts(this.isBusy);
		if (settings.bool("merge_tree_enable_clear_old_broken_detached")) store.clearBrokenDetached();
	}

	/** Bytes that a merge may read now. */
	#mostBytesToMerge(): number {
		const { settings } = this.#store.schema;
		const { busy } = this.#pool;
		const free = poolTasks(this.#store.engine) - busy;
		const enough = settings.number("number_of_free_entries_in_pool_to_lower_max_size_of_merge");
		const most = settings.number("max_bytes_to_merge_at_max_space_in_pool");
		const least = settings.number("max_bytes_to_merge_at_min_space_in_pool");
		const wanted = busy <= 1 || free >= enough ? most : least * (most / least) ** (free / enough);
		return Math.min(Math.floor(wanted), Math.floor(this.#store.places.policy.unreserved / spaceToSelect));
	}

	#mostBytesToMutate(): number {
		const { busy } = this.#pool;
		const { engine, schema } = this.#store;
		const free = poolTasks(engine) - busy;
		const isFree = busy <= 1 || free >= schema.settings.number("number_of_free_entries_in_pool_to_execute_mutation");
		return isFree ? Math.floor(this.#store.places.policy.unreserved / spaceToReserve) : 0;
	}

	/** Why two parts next to each other cannot be merged, or why one cannot be merged at all. */
	#obstacle(left: DataPart | undefined, right: DataPart): string | undefined {
		if ((left && this.#busy.has(left)) || this.#busy.has(right)) return "Some part currently in a merging or mutating process";
		if (!left) return undefined;
		if (this.#mutations.versionOf(left) !== this.#mutations.versionOf(right)) return "Some parts have differ mmutatuon version";
		const projections = ({ content }: DataPart): string => [...content.projections.keys()].sort().join();
		if (projections(left) !== projections(right)) return "Some parts contains differ projections";
		const level = this.#store.parts.outdatedLevelBetween(left.name, right.name);
		if (level <= Math.max(left.name.level, right.name.level)) return undefined;
		return `There is an outdated part in a gap between two active parts (${left.name}, ${right.name}) with merge level ${level} higher than these active parts have`;
	}

	/** Runs of parts that can be merged. The reason is one for which others cannot. */
	#mergeableRanges(): { ranges: DataPart[][]; reason: string } {
		const ranges: DataPart[][] = [];
		let reason = "";
		for (const parts of this.#store.parts.byPartition().values()) {
			let last: DataPart | undefined;
			for (const part of parts) {
				let obstacle = last && this.#obstacle(last, part);
				if (last && !obstacle) {
					ranges.at(-1)!.push(part);
					last = part;
					continue;
				}
				obstacle = this.#obstacle(undefined, part) ?? obstacle;
				if (obstacle) reason = obstacle;
				if (this.#obstacle(undefined, part)) last = undefined;
				else {
					ranges.push([part]);
					last = part;
				}
			}
		}
		return { ranges, reason };
	}

	/** Leaves out the parts on volumes where nothing is merged, so that runs end there. */
	#withoutUntouched(ranges: DataPart[][]): DataPart[][] {
		const { places } = this.#store;
		if (!places.policy.volumes.some(({ avoidsMerges }) => avoidsMerges)) return ranges;
		return ranges.flatMap((range) => {
			const runs: DataPart[][] = [[]];
			for (const part of range) {
				if (places.avoidsMerges(part)) runs.push([]);
				else runs.at(-1)!.push(part);
			}
			return runs.filter(({ length }) => length > 0);
		});
	}

	/** Why no merge can begin now, if those that run have too much memory. */
	#memoryObstacle(): string | undefined {
		const limit = this.#store.engine.memoryLimits?.merges ?? 0;
		let used = 0;
		for (const { progress } of this.#pool.works) used += progress.memory;
		if (limit === 0 || used < limit) return undefined;
		return `Current background tasks memory usage (${formatReadableSize(used)}) is more than the limit (${formatReadableSize(limit)})`;
	}

	#select(order: MergeOrder): Selected | NothingSelected {
		const obstacle = this.#memoryObstacle();
		if (obstacle) return { reason: obstacle };
		return order.partition === undefined ? this.#selectAnywhere(order) : this.#selectPartition(order.partition, order);
	}

	/** Finds the parts that are best to merge. */
	#selectAnywhere({ aggressive = false }: MergeOrder): Selected | NothingSelected {
		const { parts, schema } = this.#store;
		const { settings, metadata } = schema;
		const maxBytes = this.#mostBytesToMerge();
		if (maxBytes <= 0) return { reason: "Current value of max_source_parts_size is zero" };
		if (parts.active.length === 0) return { reason: "There are no parts in the table" };
		const { ranges } = this.#mergeableRanges();
		if (ranges.length === 0) return { reason: "No parts satisfy preconditions for merge" };
		const now = Math.floor(Date.now() / 1000);

		const mayExpire = this.#ttlStops === 0 && this.#pool.ttlMerges < settings.number("max_number_of_merges_with_ttl_in_pool");
		if (hasTtl(metadata) && mayExpire) {
			const expired = this.#selectExpired(ranges, now, maxBytes);
			if (expired.parts.length > 0) return expired;
		}
		const limits: MergeLimits = { maxBytes, maxParts: settings.number("max_parts_to_merge_at_once"), aggressive, now };
		const best = selectParts(this.#withoutUntouched(ranges), limits);
		if (best.length > 0) return { parts: best };

		const oldest = this.#oldestPartition(ranges, now);
		if (oldest !== undefined) return this.#selectPartition(oldest, { final: true, skipsMerged: true });
		return { reason: "There is no need to merge parts according to merge selector algorithm" };
	}

	#selectExpired(ranges: DataPart[][], now: number, maxBytes: number): Selected {
		const { settings, metadata } = this.#store.schema;
		const pause = settings.number("merge_with_ttl_timeout");
		const toDelete = { now, dueTimes: this.#dueToDelete, pause };
		const most = settings.number("max_bytes_to_merge_at_max_space_in_pool");
		let found = selectExpired(ranges, { ...toDelete, ...expiredRows(true), maxBytes: most });
		if (found.length === 0 && !settings.bool("ttl_only_drop_parts")) {
			found = selectExpired(this.#withoutUntouched(ranges), { ...toDelete, ...expiredRows(false), maxBytes });
		}
		const recompression = metadata.ttl?.recompression ?? [];
		if (found.length > 0 || recompression.length === 0) return { parts: found, mergeReason: "ttl_delete" };
		const parts = selectExpired(this.#withoutUntouched(ranges), {
			now,
			maxBytes,
			dueTimes: this.#dueToRecompress,
			pause: settings.number("merge_with_recompression_ttl_timeout"),
			...oldCompression(recompression, now),
		});
		return { parts, mergeReason: "ttl_recompress" };
	}

	/** The partition that has not changed for the longest time, if that is long enough for merging all of it. */
	#oldestPartition(ranges: readonly PartRange[], now: number): string | undefined {
		const { settings } = this.#store.schema;
		const least = settings.number("min_age_to_force_merge_seconds");
		if (!settings.bool("min_age_to_force_merge_on_partition_only") || least === 0) return undefined;
		const ages = new Map<string, number>();
		for (const part of ranges.flat()) {
			const { partition } = part.name;
			ages.set(partition, Math.min(ages.get(partition) ?? Number.POSITIVE_INFINITY, now - Math.floor(part.modified / 1000)));
		}
		const [oldest] = [...ages].sort((a, b) => b[1] - a[1]);
		return oldest && oldest[1] >= least ? oldest[0] : undefined;
	}

	#selectPartition(partition: string, { final, skipsMerged }: Pick<MergeOrder, "final" | "skipsMerged">): Selected | NothingSelected {
		const { parts: all, schema, places } = this.#store;
		const parts = all.inPartition(partition);
		const [first] = parts;
		if (!first) return { reason: "There are no parts inside partition" };
		if (parts.length === 1) {
			if (!final) return { reason: "There is only one part inside partition" };
			if (skipsMerged && first.name.level > 0 && (!hasTtl(schema.metadata) || knowsAllTtl(schema.metadata, first))) {
				return { reason: "Partition skipped due to optimize_skip_merged_partitions", isMerged: true };
			}
			const obstacle = this.#obstacle(first, first);
			if (obstacle) return { reason: obstacle };
		}
		for (let i = 1; i < parts.length; i++) {
			const obstacle = this.#obstacle(parts[i - 1], parts[i]!);
			if (obstacle) return { reason: obstacle };
		}
		const needed = parts.reduce((sum, part) => sum + part.bytes, 0) * spaceToSelect;
		if (places.policy.unreserved <= needed) return { reason: `Insufficient available disk space, required ${formatReadableSize(needed)}` };
		return { parts };
	}

	/** Merges parts for a query. Gives the reason if there is nothing to merge, and nothing if all is well. */
	async merge(order: MergeOrder): Promise<string | undefined> {
		if (this.#mergeStops > 0) throw new DbError("ABORTED", "Cancelled merging parts");
		let selected = this.#select(order);
		while (order.final && order.partition !== undefined && "reason" in selected && this.#busy.size > 0) {
			await this.#change(order.context);
			selected = this.#select(order);
		}
		if ("reason" in selected) {
			return selected.isMerged ? undefined : `${selected.reason}. Cannot select parts for optimization`;
		}
		await this.#merge(selected, order);
		this.trigger();
		return undefined;
	}

	/** Checks that work may go on, and lets others work now and then. */
	/** What work on parts does between two blocks: it lets others have their turn, and waits for the files that it writes. */
	#pause(files: Files): () => void | Promise<void> {
		let start = performance.now();
		return () => {
			if (this.#mergeStops > 0) throw new DbError("ABORTED", "Cancelled merging parts");
			const isLong = performance.now() - start >= turn;
			if (!isLong) return files.room?.();
			return nextTurn().then(async () => {
				await files.room?.();
				start = performance.now();
				if (this.#mergeStops > 0) throw new DbError("ABORTED", "Cancelled merging parts");
			});
		};
	}

	/** Marks parts as taken while something is done with them. */
	async #work(work: PartWork, run: () => Promise<DataPart>): Promise<void> {
		const pool = this.#pool;
		const { name, parts: sources, isMutation, reason, progress } = work;
		const type = isMutation ? "mutate" : "merge";
		const started = performance.now();
		const record = (result: Partial<PartEvent>): void => {
			const milliseconds = Math.floor(performance.now() - started);
			this.#store.record({ type, name, sources, reason, progress, milliseconds, ...result });
		};
		for (const part of work.parts) this.#busy.add(part);
		this.#works.add(work);
		pool.works.add(work);
		pool.busy++;
		record({ type: `${type}_start`, milliseconds: 0 });
		try {
			record({ part: await run() });
		} catch (error) {
			record({ error: toDbError(error) });
			throw error;
		} finally {
			pool.busy--;
			work.reservation.release();
			this.#works.delete(work);
			pool.works.delete(work);
			for (const part of work.parts) this.#busy.delete(part);
			this.#notify();
		}
	}

	/** Of the disks in the volume of a merge, the one with the least of the partition's large parts, if the settings ask for that. */
	#leastFilledDisk(parts: readonly DataPart[], bytes: number, volumeIndex: number): Disk | undefined {
		const { places, schema, parts: all } = this.#store;
		const least = schema.settings.number("min_bytes_to_rebalance_partition_over_jbod");
		if (least === 0 || bytes < least) return undefined;
		const { partition } = parts[0]!.name;
		const filled = new Map(places.policy.volumes[volumeIndex]!.disks.map((disk) => [disk, 0]));
		const add = (disk: Disk, size: number): void => {
			const sum = filled.get(disk);
			if (sum !== undefined) filled.set(disk, sum + size);
		};
		for (const part of all.active) {
			const isGoing = parts.includes(part) || this.#busy.has(part);
			if (part.name.partition === partition && part.bytes >= least && !part.inMemory && !isGoing) add(places.diskOf(part), part.bytes);
		}
		for (const { name, reservation } of this.#works) {
			if (name.partition === partition && reservation.bytes >= least) add(reservation.disk, reservation.bytes);
		}
		const smallest = Math.min(...filled.values());
		const candidates = [...filled].filter(([, sum]) => sum === smallest);
		return candidates[Math.floor(Math.random() * candidates.length)]?.[0];
	}

	#reserveForMerge(parts: readonly DataPart[]): Reservation {
		const { places, schema } = this.#store;
		const bytes = Math.ceil(parts.reduce((sum, part) => sum + part.bytes, 0) * spaceToReserve);
		const ttl = new PartTtl();
		for (const { content } of parts) ttl.merge(content.ttl);
		const firstVolume = Math.max(0, ...parts.map((part) => places.volumeIndexOf(part)));
		const preferred = this.#leastFilledDisk(parts, bytes, firstVolume);
		const reservation = places.tryReserve({ bytes, rules: moveRules(schema.metadata), moves: ttl.moves, preferred, firstVolume });
		if (!reservation) throw new DbError("NOT_ENOUGH_SPACE", "Not enough space for merging parts");
		return reservation;
	}

	async #merge({ parts, mergeReason: reason = "regular" }: Selected, { context, deduplicateBy }: MergeOrder): Promise<void> {
		const store = this.#store;
		const { folder, schema, rules } = store;
		const reservation = this.#reserveForMerge(parts);
		const { files } = reservation.disk;
		const name = mergedName(parts);
		const temporary = `tmp_merge_${name}`;
		const pool = this.#pool;
		const forTtl = reason !== "regular";
		const progress = newProgress();
		await this.#work({ name, parts, isMutation: false, started: Date.now(), reason, progress, reservation }, async () => {
			store.temporary.add(temporary);
			if (forTtl) pool.ttlMerges++;
			try {
				files.remove(`${folder}/${temporary}`);
				const part = await store.engine.merges.merge({
					files,
					parts,
					schema,
					rules,
					context,
					name,
					path: `${folder}/${temporary}`,
					time: Math.floor(Date.now() / 1000),
					removesExpired: this.#ttlStops === 0,
					deduplicateBy,
					uuid: schema.settings.bool("assign_part_uuids") ? randomUuid() : undefined,
					committedSequence: this.#options.committedSequence?.(),
					progress,
					pause: this.#pause(files),
				});
				await store.settled([part]);
				store.commit(part);
				await store.settled([part]);
				store.log("debug", `Merged ${parts.length} parts into ${name}`);
				return part;
			} catch (error) {
				files.remove(`${folder}/${temporary}`);
				throw error;
			} finally {
				if (forTtl) pool.ttlMerges--;
				store.temporary.delete(temporary);
			}
		});
	}

	/** The first part that has to go through a mutation, and its name after that. */
	#selectMutation(): { part: DataPart; name: PartName } | undefined {
		if (this.#mutations.list.length === 0) return undefined;
		const most = this.#mostBytesToMutate();
		for (const part of this.#store.parts.active) {
			if (this.#busy.has(part) || part.bytes > most) continue;
			const waiting = this.#mutations.waitingFor(part);
			if (waiting.length === 0) continue;
			// Columns that get a new name must have it before anything else is done with them.
			const isBarrier = waiting.map(({ commands }) => commands.some(({ kind }) => kind === "rename_column"));
			const next = isBarrier.indexOf(true);
			const last = waiting[next < 0 ? waiting.length - 1 : Math.max(0, next - 1)]!;
			return { part, name: part.name.withMutation(last.version) };
		}
		return undefined;
	}

	async #mutate(part: DataPart, name: PartName): Promise<void> {
		const store = this.#store;
		const temporary = `tmp_mut_${name}`;
		const progress = newProgress();
		const disk = store.places.diskOf(part);
		const reservation = disk.reserve(Math.max(1024 * 1024, Math.ceil(part.bytes * spaceToReserve)));
		if (!reservation) throw new DbError("NOT_ENOUGH_SPACE", `Not enough space for mutating part '${part.name}'`);
		const work: PartWork = { name, parts: [part], isMutation: true, started: Date.now(), reason: "not_a_merge", progress, reservation };
		await this.#work(work, async () => {
			store.temporary.add(temporary);
			try {
				const result = await this.#options.mutate(part, name, progress, this.#pause(disk.files));
				await store.settled([result]);
				store.commit(result);
				await store.settled([result]);
				this.#mutations.report(part, name.mutation);
				return result;
			} catch (error) {
				part.files.remove(`${store.folder}/${temporary}`);
				const failure = toDbError(error);
				if (failure.codeName !== "ABORTED") this.#mutations.report(part, name.mutation, failure.display());
				throw error;
			} finally {
				store.temporary.delete(temporary);
			}
		});
	}

	/** Waits until all parts have gone through a mutation. Throws if that fails. */
	async waitForMutation(version: number, context: QueryContext): Promise<void> {
		while (this.#isRunning && !this.#mutations.isDone(version)) {
			await this.#change(context);
		}
	}
}
