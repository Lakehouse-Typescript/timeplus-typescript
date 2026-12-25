/**
 * In each thread that loads it, the disk refuses files of new parts, or something happens while they are written. The file that is
 * named in `DISK_HOOKS` says what, see {@link DiskHooks}. A thread for merges starts with this file.
 */

import fs, { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isMainThread, parentPort } from "node:worker_threads";

/** Moments in the life of new parts that a thread writes for the engine. */
export const moments = [
	"before the first file",
	"between two files",
	"after the last file",
	"before the first part is in its place",
	"before the second part is in its place",
] as const;

export interface DiskHooks {
	/** Which files cannot be written. */
	readonly refuses?: string;
	/** When the process is killed. */
	readonly killsAt?: Moment;
	/** When the thread waits until this changes. */
	readonly holdsAt?: Moment;
}

type Moment = (typeof moments)[number];

const { openSync, renameSync } = fs;
const file = (): string => process.env.DISK_HOOKS!;
const heldFile = (): string => `${file()}.held`;

export function setHooks(hooks: DiskHooks): void {
	rmSync(heldFile(), { force: true });
	writeFileSync(`${file()}.new`, JSON.stringify(hooks));
	renameSync(`${file()}.new`, file());
}

const hooks = (): DiskHooks => JSON.parse(readFileSync(file(), "utf8"));

const nobody = new Int32Array(new SharedArrayBuffer(4));

function reach(moment: Moment): void {
	const { killsAt, holdsAt } = hooks();
	if (killsAt === moment) {
		process.kill(process.pid, "SIGKILL");
		for (;;);
	}
	if (holdsAt !== moment) return;
	writeFileSync(heldFile(), "");
	while (hooks().holdsAt === moment) Atomics.wait(nobody, 0, 0, 5);
}

/** Waits until a thread is held. */
export async function whenHeld(): Promise<void> {
	while (!existsSync(heldFile())) await new Promise((wake) => setTimeout(wake, 5));
}

let files = 0;
/** What happened in this thread so far: files that were refused, and parts of other threads that got their place. */
export const counts = { refused: 0, parts: 0 };

fs.openSync = (path, ...options) => {
	if (String(path).includes("/tmp_insert_")) {
		const { refuses } = hooks();
		if (refuses && new RegExp(refuses).test(String(path))) {
			counts.refused++;
			throw new Error("ENOSPC: no space left on device");
		}
		if (!isMainThread && ++files === 1) reach("before the first file");
		if (!isMainThread && files === 4) reach("between two files");
	}
	return openSync(path, ...options);
};
fs.renameSync = (from, to) => {
	if (String(from).includes("/tmp_insert_t") && !String(to).includes("/tmp_insert_t")) {
		reach(counts.parts++ === 0 ? "before the first part is in its place" : "before the second part is in its place");
	}
	renameSync(from, to);
};
syncBuiltinESMExports();

if (!isMainThread) {
	const post = parentPort!.postMessage.bind(parentPort);
	parentPort!.postMessage = (message) => {
		if (message.kind === "done" && !message.progress) reach("after the last file");
		files = 0;
		post(message);
	};
	await import("../../src/storage/threads/merge-worker.ts");
}
