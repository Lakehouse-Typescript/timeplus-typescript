/**
 * Runs inside of a server (`node --import=…`) and writes down each second what the process takes and how long its thread was busy
 * without a break: lines of JSON in `usage.jsonl` of the working directory. With `--expose-gc` memory is what is really in use.
 */

import { appendFileSync } from "node:fs";

export interface Usage {
	/** Milliseconds since 1970. */
	readonly time: number;
	/** In MB. */
	readonly heap: number;
	readonly buffers: number;
	readonly rss: number;
	/** Things that keep a process alive, by kind. */
	readonly resources: Readonly<Record<string, number>>;
	/** The longest time in milliseconds in which nothing else had a turn. */
	readonly pause: number;
	/** The same, but only the time that the thread has worked. It is less if other programs take the processor or the disk is slow. */
	readonly work: number;
}

const interval = 4;
const megabytes = (bytes: number): number => Math.round(bytes / 1e5) / 10;
const collect = (globalThis as { gc?: () => void }).gc;
let last = performance.now();
let pause = 0;
let lastWork = 0;
let work = 0;

/** Milliseconds that this thread has worked. */
const worked = (): number => {
	const { user, system } = process.threadCpuUsage();
	return (user + system) / 1000;
};

setInterval(() => {
	const now = performance.now();
	pause = Math.max(pause, now - last - interval);
	last = now;
	const sum = worked();
	work = Math.max(work, sum - lastWork);
	lastWork = sum;
}, interval).unref();

let ticks = 0;
setInterval(() => {
	if (collect && ++ticks % 15 === 0) {
		collect();
		last = performance.now();
		lastWork = worked();
	}
	const { heapUsed, arrayBuffers, rss } = process.memoryUsage();
	const resources: Record<string, number> = {};
	for (const kind of process.getActiveResourcesInfo()) resources[kind] = (resources[kind] ?? 0) + 1;
	const usage: Usage = {
		time: Date.now(),
		heap: megabytes(heapUsed),
		buffers: megabytes(arrayBuffers),
		rss: megabytes(rss),
		resources,
		pause: Math.round(pause),
		work: Math.round(work),
	};
	appendFileSync("usage.jsonl", `${JSON.stringify(usage)}\n`);
	pause = 0;
	work = 0;
}, 1000).unref();
