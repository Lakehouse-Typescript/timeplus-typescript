import { DbError, toDbError } from "../../common/errors.ts";
import { whenReady } from "../../functions/not-ready.ts";
import { nextTurn } from "../../processors/run.ts";
import type { Disk, Reservation } from "../disks/disk.ts";
import { Volume } from "../disks/policy.ts";
import type { Files } from "../files.ts";
import { fullPath } from "../full-path.ts";
import type { Maintenance } from "./maintenance.ts";
import { flushPart } from "./memory-parts.ts";
import { type DataPart, loadPart } from "./part.ts";
import { newProgress } from "./part-log.ts";
import { moveRules } from "./part-places.ts";
import type { PartStore } from "./part-store.ts";
import { chooseTtl } from "./ttl-info.ts";

/** Folder for copies that are not complete yet. */
const MOVING = "moving";
/** Bytes that are copied at once. */
const pieceSize = 4 * 1024 * 1024;
/** Milliseconds between two looks at the parts, and the most when there was nothing to do for long. */
const firstPause = 1000;
const longestPause = 600_000;

const cancelled = (): DbError => new DbError("ABORTED", "Cancelled moving parts.");

interface Move {
	readonly part: DataPart;
	readonly reservation: Reservation;
}

/** The largest parts of a disk that have to go so that enough space is free, and no more than that. */
class LargestParts {
	#needed: number;
	#sum = 0;
	/** The smallest one first. */
	#parts: DataPart[] = [];

	constructor(needed: number) {
		this.#needed = needed;
	}

	add(part: DataPart): void {
		const isEnough = this.#sum >= this.#needed;
		if (isEnough && this.#parts.length > 0 && this.#parts[0]!.bytes >= part.bytes) return;
		this.#parts.push(part);
		this.#parts.sort((a, b) => a.bytes - b.bytes || (String(a.name) < String(b.name) ? -1 : 1));
		this.#sum += part.bytes;
		if (isEnough) this.#shrink();
	}

	/** Some space gets free in another way. */
	needLess(bytes: number): void {
		this.#needed = Math.max(0, this.#needed - bytes);
		this.#shrink();
	}

	#shrink(): void {
		while (this.#parts.length > 0 && this.#sum - this.#parts[0]!.bytes >= this.#needed) this.#sum -= this.#parts.shift()!.bytes;
	}

	get parts(): readonly DataPart[] {
		return this.#parts;
	}
}

/** Moves parts to other disks: when a `TTL` says so, when a disk gets full, and when somebody asks for it. */
export class PartMoves {
	readonly #store: PartStore;
	readonly #maintenance: Maintenance;
	readonly #running = new Set<Promise<void>>();
	#isRunning = false;
	#pause = firstPause;
	#cancelTimer: (() => void) | undefined;

	constructor(store: PartStore, maintenance: Maintenance) {
		this.#store = store;
		this.#maintenance = maintenance;
	}

	start(): void {
		for (const { files } of this.#store.places.writable) files.remove(`${this.#store.folder}/${MOVING}`);
		this.#isRunning = true;
		this.trigger();
	}

	async stop(): Promise<void> {
		this.#isRunning = false;
		this.#cancelTimer?.();
		this.#cancelTimer = undefined;
		await Promise.allSettled(this.#running);
	}

	/** Looks at once for parts to move, if there is more than one disk. */
	trigger(): void {
		this.#pause = firstPause;
		this.#schedule(0);
	}

	#schedule(milliseconds: number): void {
		this.#cancelTimer?.();
		this.#cancelTimer = undefined;
		if (!this.#isRunning || !this.#store.places.policy.hasMoves) return;
		this.#cancelTimer = this.#store.engine.background.schedule(() => this.#round(), milliseconds, this.#store.name);
	}

	async #round(): Promise<void> {
		try {
			const moves = this.#select();
			if (moves.length > 0) {
				await this.#run(moves);
				this.#pause = firstPause;
			} else this.#pause = Math.min(longestPause, this.#pause * 1.1);
		} catch (error) {
			const failure = toDbError(error);
			if (failure.codeName !== "ABORTED") this.#store.log("error", failure.display());
			this.#pause = Math.min(longestPause, this.#pause * 2);
		}
		this.#schedule(this.#pause);
	}

	/** Finds the parts that a rule wants somewhere else, and those that have to leave a full disk. */
	#select(): Move[] {
		const { places, parts, schema } = this.#store;
		const { policy } = places;
		const rules = moveRules(schema.metadata);
		const full = new Map<Disk, LargestParts>();
		for (const volume of policy.volumes.slice(0, -1)) {
			for (const disk of volume.disks) {
				const wanted = Math.floor(disk.total * policy.moveFactor);
				const { unreserved } = disk;
				if (unreserved < wanted) full.set(disk, new LargestParts(wanted - unreserved));
			}
		}
		if (full.size === 0 && rules.length === 0) return [];
		const now = Math.floor(Date.now() / 1000);
		const moves: Move[] = [];
		for (const part of parts.active) {
			if (part.inMemory || this.#maintenance.isBusy(part)) continue;
			const disk = places.diskOf(part);
			const rule = chooseTtl(rules, part.content.ttl.moves, now, true);
			const place = rule && places.destinationOf(rule);
			const isThere = place instanceof Volume ? place.has(disk) : place === disk;
			const reservation = place && !isThere ? place.reserve(part.bytes) : undefined;
			if (reservation) {
				moves.push({ part, reservation });
				full.get(disk)?.needLess(part.bytes);
			} else full.get(disk)?.add(part);
		}
		for (const [disk, { parts: largest }] of full) {
			const firstVolume = policy.volumeIndexOf(disk) + 1;
			for (const part of largest) {
				const reservation = policy.reserve(part.bytes, firstVolume);
				// Those that come next are larger still.
				if (!reservation) break;
				moves.push({ part, reservation });
			}
		}
		return moves;
	}

	/** Moves parts for a query. */
	async move(parts: readonly DataPart[], place: Volume | Disk): Promise<void> {
		const { folder } = this.#store;
		const moves: Move[] = [];
		try {
			for (const part of parts) {
				const reservation = place.reserve(part.bytes);
				if (!reservation) throw new DbError("NOT_ENOUGH_SPACE", `Move is not possible. Not enough space on '${place.name}'`);
				moves.push({ part, reservation });
				const { files } = reservation.disk;
				const path = `${folder}/${part.name}`;
				if (files.exists(path)) {
					throw new DbError("DIRECTORY_ALREADY_EXISTS", `Move is not possible: ${fullPath(files, path)} already exists`);
				}
				if (this.#maintenance.isBusy(part)) {
					const message = `Cannot move part '${part.name}' because it's participating in background process`;
					throw new DbError("PART_IS_TEMPORARILY_LOCKED", message);
				}
			}
		} catch (error) {
			for (const { reservation } of moves) reservation.release();
			throw error;
		}
		await this.#run(moves);
	}

	async #run(moves: readonly Move[]): Promise<void> {
		const release = this.#maintenance.hold(moves.map(({ part }) => part));
		const work = this.#moveAll(moves).finally(() => {
			release();
			for (const { reservation } of moves) reservation.release();
			this.#running.delete(work);
		});
		this.#running.add(work);
		await work;
	}

	async #moveAll(moves: readonly Move[]): Promise<void> {
		const store = this.#store;
		store.log("information", `Got ${moves.length} parts to move.`);
		for (const { part, reservation } of moves) {
			const started = performance.now();
			const { disk } = reservation;
			const record = (result: { part?: DataPart; error?: DbError }): void => {
				const milliseconds = Math.floor(performance.now() - started);
				store.record({ type: "move", name: part.name, sources: [part], milliseconds, progress: newProgress(), ...result });
			};
			const path = `${store.folder}/${MOVING}/${part.name}`;
			try {
				const copy = await this.#copy(part, disk.files, path);
				await store.settled([copy]);
				if (!this.#isRunning) throw cancelled();
				if (!store.move(part, copy)) disk.files.remove(path);
				await store.settled([part]);
				record({ part: copy });
			} catch (error) {
				disk.files.remove(path);
				record({ error: toDbError(error) });
				throw error;
			}
		}
	}

	/** Copies a part to another disk. Others have their turn between the pieces. */
	async #copy(part: DataPart, files: Files, path: string): Promise<DataPart> {
		files.remove(path);
		const store = this.#store;
		if (part.inMemory) return flushPart(part, files, path, store.backgroundContext());
		part.readers++;
		try {
			await copyFolder(part.files, part.path, files, path, async () => {
				await nextTurn();
				await files.room?.();
				if (!this.#isRunning) throw cancelled();
			});
		} finally {
			part.readers--;
		}
		return loadPart(files, path, part.name, part.schema);
	}
}

/** Copies all files of a folder to other files. `pause` is called after each piece. */
async function copyFolder(source: Files, from: string, target: Files, to: string, pause: () => Promise<void>): Promise<void> {
	target.makeFolder(to);
	for (const name of source.list(from)) {
		const [old, copy] = [`${from}/${name}`, `${to}/${name}`];
		if (source.isFolder(old)) {
			await copyFolder(source, old, target, copy, pause);
			continue;
		}
		const size = source.size(old);
		if (size <= pieceSize) {
			const bytes = whenReady(() => source.read(old));
			target.write(copy, bytes instanceof Promise ? await bytes : bytes);
			await target.room?.();
		} else {
			const input = source.open(old, "read");
			const output = target.open(copy, "write");
			try {
				for (let at = 0; at < size; at += pieceSize) {
					const bytes = whenReady(() => input.read(at, pieceSize));
					output.append(bytes instanceof Promise ? await bytes : bytes);
					await pause();
				}
			} finally {
				input.close();
				output.close();
			}
		}
		await pause();
	}
}
