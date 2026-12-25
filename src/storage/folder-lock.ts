import { spawnSync } from "node:child_process";
import {
	accessSync,
	closeSync,
	constants,
	fstatSync,
	ftruncateSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { REVISION } from "../common/version.ts";

/** Keeps a data folder for one process, with the file `status` and the lock on it that Proton has too. */

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** Makes a folder to write to, and says in plain words why if that cannot be. */
export function makeFolder(folder: string): void {
	try {
		mkdirSync(folder, { recursive: true });
		accessSync(folder, constants.W_OK);
	} catch (error) {
		let nearest = resolve(folder);
		while (!statSync(nearest, { throwIfNoEntry: false }) && dirname(nearest) !== nearest) nearest = dirname(nearest);
		let reason = (error as Error).message;
		if (!statSync(nearest).isDirectory()) reason = `${nearest} is a file`;
		else {
			try {
				accessSync(nearest, constants.W_OK);
			} catch (cause) {
				reason = codeOf(cause) === "EROFS" ? `${nearest} can only be read` : `there is no permission to write to ${nearest}`;
			}
		}
		throw new DbError("CANNOT_CREATE_DIRECTORY", encodeUtf8(`Cannot write to the folder ${resolve(folder)}: ${reason}`));
	}
}

/** What Proton writes into the file. The time is that of the machine. */
function aboutUs(): string {
	const time = new Date();
	const local = new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString();
	return `PID: ${process.pid}\nStarted at: ${local.slice(0, 19).replace("T", " ")}\nRevision: ${REVISION}\n`;
}

/**
 * Locks an open file as `flock(2)` does. The program locks what we have opened, so that the lock stays when the program has ended, and goes
 * when we close the file or die. Undefined if there is no such program.
 */
function lockFile(descriptor: number): boolean | undefined {
	const { status, error } = spawnSync("flock", ["-n", "-x", "3"], { stdio: ["ignore", "ignore", "ignore", descriptor] });
	if (error || status === null) return undefined;
	return status === 0 ? true : status === 1 ? false : undefined;
}

/** When a process started, in milliseconds since 1970; undefined if there is none, and 0 if nobody can tell. */
function startOf(pid: number): number | undefined {
	if (pid === process.pid) return performance.timeOrigin;
	try {
		process.kill(pid, 0);
	} catch (error) {
		if (codeOf(error) === "ESRCH") return undefined;
	}
	const { stdout } = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
	return Date.parse(stdout?.trim() ?? "") || 0;
}

/** Whether the process that wrote the file is still there. Another one can have its number by now, but that one has started later. */
function isAlive(text: string): boolean {
	const pid = /^PID: (\d+)$/m.exec(text)?.[1];
	const written = Date.parse(/^Started at: (.+)$/m.exec(text)?.[1]?.replace(" ", "T") ?? "");
	if (pid === undefined) return false;
	const start = startOf(Number(pid));
	return start !== undefined && !(start > written + 1500);
}

/** Without locks of the system, whoever makes the file has the folder. It is there with all of its text at once. */
function claimFile(path: string): number | undefined {
	const own = `${path}.${process.pid}`;
	writeFileSync(own, aboutUs(), { mode: 0o640 });
	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				linkSync(own, path);
				return openSync(path, "r+");
			} catch (error) {
				if (codeOf(error) !== "EEXIST") throw error;
			}
			const text = readFileSync(path, "utf8");
			if (isAlive(text)) return undefined;
			// Two processes can come here at once. If one moves away the file of the other, it puts it back.
			const old = `${own}.old`;
			renameSync(path, old);
			if (readFileSync(old, "utf8") !== text) {
				renameSync(old, path);
				return undefined;
			}
			rmSync(old);
		}
		return undefined;
	} finally {
		rmSync(own);
	}
}

/** Opens the file for us alone; undefined if somebody else has it. */
function openStatus(path: string): number | undefined {
	for (;;) {
		const descriptor = openSync(path, "a", 0o640);
		const isOurs = lockFile(descriptor);
		// The one before us may have removed the file in the meantime.
		if (isOurs && statSync(path, { throwIfNoEntry: false })?.ino === fstatSync(descriptor).ino) return descriptor;
		closeSync(descriptor);
		if (isOurs === undefined) return claimFile(path);
		if (!isOurs) return undefined;
	}
}

/** Takes a folder until the function that comes back is called, or until the process ends. Throws if somebody else has it. */
export function lockFolder(folder: string): () => void {
	makeFolder(folder);
	const path = join(folder, "status");
	const descriptor = openStatus(path);
	if (descriptor === undefined) {
		const message = `Cannot lock file ${encodeUtf8(path)}. Another server instance in same directory is already running`;
		throw new DbError("CANNOT_OPEN_FILE", message);
	}
	ftruncateSync(descriptor);
	writeSync(descriptor, aboutUs());
	let isLocked = true;
	return () => {
		if (!isLocked) return;
		isLocked = false;
		rmSync(path, { force: true });
		closeSync(descriptor);
	};
}
