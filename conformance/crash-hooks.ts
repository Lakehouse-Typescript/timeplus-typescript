/**
 * Loaded into a server with `--import`: counts the changes that all its threads make to files below `CRASH_FOLDER`, and kills the process
 * right before one of them. A port of its own, `CRASH_PORT`, takes the orders:
 *
 * - `/count` gives the number of changes until now,
 * - `/kill?in=5` lets the process die before the fifth change from now on; with `&torn=1` half of the bytes are written if it is a write.
 *
 * `CRASH_IN` in the environment does the same for the changes of the start. What was about to happen stands in `CRASH_FOLDER/../killed-at.txt`.
 */

import fs from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import threads, { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";

const folder = `${resolve(process.env.CRASH_FOLDER!)}/`;
const NAME = "changes of files";
/** The number of changes, the one that the process does not survive, and whether it is made by half. */
const state = isMainThread ? new Int32Array(new SharedArrayBuffer(12)) : (getEnvironmentData(NAME) as Int32Array);
const original = { ...fs };
const paths = new Map<number, string>();

/** Counts a change. `half` makes a part of it. */
function change(what: string, path: unknown, half?: () => void): void {
	const full = resolve(String(path));
	if (!`${full}/`.startsWith(folder)) return;
	if (Atomics.add(state, 0, 1) + 1 !== Atomics.load(state, 1)) return;
	const isTorn = Atomics.load(state, 2) === 1 && half !== undefined;
	const { stack } = new Error();
	const lines = [`${what}${isTorn ? " (half of it)" : ""} ${full}`, isMainThread ? "main thread" : "other thread", stack];
	original.writeFileSync(join(folder, "../killed-at.txt"), lines.join("\n"));
	if (isTorn) half();
	process.kill(process.pid, "SIGKILL");
	for (;;);
}

const mutable = fs as { -readonly [Name in keyof typeof fs]: any };

mutable.openSync = (path: string, flags: string | number = "r", mode?: number): number => {
	const writes = typeof flags === "string" ? /[wa+]/.test(flags) : (flags & 3) !== 0;
	if (writes && !original.existsSync(path)) change("create", path);
	else if (writes && String(flags).startsWith("w")) change("empty", path);
	const descriptor = original.openSync(path, flags, mode);
	if (writes) paths.set(descriptor, path);
	return descriptor;
};
mutable.closeSync = (descriptor: number): void => {
	paths.delete(descriptor);
	original.closeSync(descriptor);
};
mutable.writeSync = (descriptor: number, bytes: Uint8Array, offset = 0, length = bytes.length - offset, position?: number | null) => {
	const path = paths.get(descriptor);
	if (path !== undefined) {
		change("write", path, () => original.writeSync(descriptor, bytes, offset, Math.floor(length / 2), position));
	}
	return original.writeSync(descriptor, bytes, offset, length, position);
};
mutable.ftruncateSync = (descriptor: number, size: number): void => {
	change("truncate", paths.get(descriptor) ?? "/");
	original.ftruncateSync(descriptor, size);
};
mutable.writeFileSync = (path: string, data: string | Uint8Array, options?: fs.WriteFileOptions): void => {
	change("write file", path, () => original.writeFileSync(path, data.slice(0, data.length / 2), options));
	original.writeFileSync(path, data, options);
};
mutable.mkdirSync = (path: string, options?: fs.MakeDirectoryOptions): string | undefined => {
	if (!original.existsSync(path)) change("make folder", path);
	return original.mkdirSync(path, options);
};
mutable.renameSync = (from: string, to: string): void => {
	change("rename", `${from}`);
	original.renameSync(from, to);
};
mutable.linkSync = (from: string, to: string): void => {
	change("link", to);
	original.linkSync(from, to);
};
mutable.unlinkSync = (path: string): void => {
	change("remove", path);
	original.unlinkSync(path);
};

/** Removes one file after another, as the original does, in the order of the folder. */
function remove(path: string): void {
	const found = original.lstatSync(path, { throwIfNoEntry: false });
	if (!found) return;
	if (found.isDirectory()) {
		for (const name of original.readdirSync(path)) remove(join(path, name));
		change("remove folder", path);
		original.rmdirSync(path);
	} else {
		change("remove", path);
		original.unlinkSync(path);
	}
}
mutable.rmSync = (path: string, options?: fs.RmOptions): void => {
	if (options?.recursive && `${resolve(path)}/`.startsWith(folder)) remove(path);
	else {
		if (original.existsSync(path)) change("remove", path);
		original.rmSync(path, options);
	}
};

if (isMainThread) {
	setEnvironmentData(NAME, state);
	const first = Number(process.env.CRASH_IN ?? 0);
	if (first > 0) state.set([0, first, process.env.CRASH_TORN === "1" ? 1 : 0]);
	const { Worker } = threads;
	(threads as { Worker: typeof Worker }).Worker = class extends Worker {
		constructor(file: string | URL, options: threads.WorkerOptions = {}) {
			super(file, { ...options, execArgv: [...(options.execArgv ?? []), `--import=${import.meta.filename}`] });
		}
	};
	const server = createServer(({ url = "/" }, response) => {
		const { pathname, searchParams } = new URL(url, "http://localhost");
		if (pathname === "/kill") {
			Atomics.store(state, 2, searchParams.get("torn") === "1" ? 1 : 0);
			Atomics.store(state, 1, Atomics.load(state, 0) + Number(searchParams.get("in")));
		}
		response.end(String(Atomics.load(state, 0)));
	});
	server.listen(Number(process.env.CRASH_PORT), "127.0.0.1");
	server.unref();
}
syncBuiltinESMExports();
