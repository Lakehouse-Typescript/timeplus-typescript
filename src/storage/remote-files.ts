import { NotReady } from "../functions/not-ready.ts";
import type { Disk } from "./disks/disk.ts";
import type { Files, OpenFile } from "./files.ts";

/** Files that are far away: reading them can take several tries, and what is written is not safe at once. */

/** A folder or a file, and the files that it belongs to. */
export interface Place {
	readonly files: Files;
	readonly path: string;
}

/** Waits until what was written in some places is safe. Gives nothing if there is no need to wait. */
export function settled(places: Iterable<Place>): Promise<void> | undefined {
	const waits: Promise<void>[] = [];
	for (const { files, path } of places) if (files.settle) waits.push(files.settle(path));
	return waits.length > 0 ? Promise.all(waits).then(() => {}) : undefined;
}

/** Makes something out of a folder once it is known what is in it. Waits only if one of the disks is far away. */
export function withFolder<Result>(disks: readonly Disk[], path: string, make: () => Result, all = false): Result | Promise<Result> {
	const far = disks.filter(({ files }) => files.prepare);
	if (far.length === 0) return make();
	return Promise.all(far.map(({ files }) => files.prepare!(path, all))).then(async () => {
		const result = make();
		await settled(far.map(({ files }) => ({ files, path })));
		return result;
	});
}

/** Work that says each time what it has to wait for. */
export type Waiting<Result> = Generator<NotReady, Result>;

/** Reads some bytes of a file. */
export function* readPiece(file: OpenFile, offset: number, length: number): Waiting<Uint8Array> {
	let last: NotReady | undefined;
	for (;;) {
		try {
			const bytes = file.read(offset, length);
			last?.release();
			return bytes;
		} catch (error) {
			if (!(error instanceof NotReady)) throw error;
			last = error;
			yield error;
		}
	}
}

/** Does work that never has to wait. */
export function finishNow<Result>(work: Waiting<Result>): Result {
	const step = work.next();
	if (!step.done) throw step.value;
	return step.value;
}

/** Does work and waits when it has to. */
export async function finishLater<Result>(work: Waiting<Result>): Promise<Result> {
	for (;;) {
		const step = work.next();
		if (step.done) return step.value;
		await step.value.ready;
	}
}

/** Removes a folder once nobody reads it any more. */
export async function removeWhenUnread({ files, path }: Place, isRead: () => boolean): Promise<void> {
	while (isRead()) await new Promise((wake) => setTimeout(wake, 100));
	files.remove(path);
}
