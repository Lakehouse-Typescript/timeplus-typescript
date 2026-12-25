import { bytesToString } from "../../common/bstr.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { sipHash128 } from "../../common/hash/sip.ts";
import { nodeModule } from "../../common/node.ts";
import { effectiveLines, indexOptions, type PackageIndexes, type PythonPackages, requirementsIn } from "./packages.ts";

/** Installs what a file `requirements.txt` in some other place asks for, and looks from time to time whether it asks for more. */

export interface RequirementsOptions extends PackageIndexes {
	/** Where the file is, for messages. */
	readonly url: string;
	/** Reads the file, or only its start if it has more than `most` bytes. */
	readonly read: (most: number, signal: AbortSignal) => Promise<Uint8Array>;
	/** Seconds between two looks at the file. With 0, one is enough. */
	readonly pause: number;
	/** Undefined if there is no Python. */
	readonly packages: () => PythonPackages | undefined;
	readonly log: (level: "debug" | "information" | "warning" | "error", message: string) => void;
}

/** Bytes that the file may have. */
const LARGEST_FILE = 1 << 20;
/** Seconds until the next try after one that failed; twice as many after each further one. */
const FIRST_RETRY = 30;
const LAST_RETRY = 300;
/** Has the digest of the last file whose packages were all installed. */
const MARKER = ".s3_requirements_applied";

/** Tells one file from another. */
const digestOf = (file: Uint8Array): string => sipHash128(file).toString(16).padStart(32, "0");

export class PythonRequirements {
	readonly #options: RequirementsOptions;
	readonly #end = new AbortController();
	#running: Promise<void> | undefined;
	#lastTask: string | undefined;

	constructor(options: RequirementsOptions) {
		this.#options = options;
	}

	/** Goes on in the background. Nothing that goes wrong there is more than a message. */
	start(): void {
		this.#options.log("information", `Started Python requirements reconciler for '${this.#options.url}'`);
		this.#running = this.#run();
	}

	async stop(): Promise<void> {
		this.#end.abort();
		await this.#running;
	}

	async #run(): Promise<void> {
		const { url, pause, log } = this.#options;
		const packages = this.#options.packages();
		if (!packages?.folder) {
			const reason = packages ? "PYTHONUSERBASE is not set" : "the embedded Python interpreter is not initialized";
			log("warning", `Skipping Python requirements reconciliation from '${url}': ${reason}`);
			return;
		}
		let retry = FIRST_RETRY;
		for (let attempt = 1; !this.#end.signal.aborted; attempt++) {
			const isDone = await this.follow(packages, attempt).catch((error: unknown) => {
				if (this.#end.signal.aborted) return false;
				const reason = toDbError(error).display();
				log("error", `Failed to reconcile Python requirements from '${url}' (attempt ${attempt}): ${reason}`);
				return false;
			});
			if (this.#end.signal.aborted || (isDone && pause === 0)) return;
			if (isDone) retry = FIRST_RETRY;
			else log("warning", `Python requirements reconciliation attempt ${attempt} did not complete, retrying in ${retry}s`);
			await this.#wait(isDone ? pause : retry);
			if (!isDone) retry = Math.min(retry * 2, LAST_RETRY);
		}
	}

	#wait(seconds: number): Promise<void> {
		const { signal } = this.#end;
		return new Promise((done) => {
			const timer = setTimeout(end, seconds * 1000);
			// A process with nothing else to do may end.
			(timer as { unref?(): void }).unref?.();
			signal.addEventListener("abort", end);
			function end(): void {
				clearTimeout(timer);
				signal.removeEventListener("abort", end);
				done();
			}
		});
	}

	/** Looks at the file once. Tells whether all that it asks for is there. Packages that it no longer names stay. */
	async follow(packages: PythonPackages, attempt: number): Promise<boolean> {
		const { url, read, log, indexUrl, extraIndexUrls } = this.#options;
		indexOptions({ indexUrl, extraIndexUrls });
		const file = await read(LARGEST_FILE, this.#end.signal);
		if (file.length > LARGEST_FILE) {
			const message = `Python requirements file '${url}' is too large: ${file.length} bytes (max ${LARGEST_FILE})`;
			throw new DbError("BAD_ARGUMENTS", message);
		}
		const level = attempt === 1 ? "information" : "debug";
		const text = bytesToString(file);
		if (effectiveLines(text).length === 0) {
			log(level, `Python requirements file '${url}' has no requirements, nothing to install`);
			return true;
		}
		const wanted = requirementsIn(text);
		const digest = digestOf(file);
		if (this.#applied(packages.folder!) === digest) {
			log(level, `Python requirements from '${url}' are already applied (digest ${digest}), skipping`);
			return true;
		}
		const count = `${wanted.length} requirement(s), digest ${digest} (attempt ${attempt})`;
		log("information", `Applying Python requirements from '${url}': ${count}`);
		if (this.#lastTask !== undefined) packages.forget(this.#lastTask);
		const id = `s3-requirements-${digest.slice(0, 8)}-attempt-${attempt}`;
		this.#lastTask = id;
		try {
			await packages.installList(wanted, { id, indexUrl, extraIndexUrls }, (stop) => {
				if (this.#end.signal.aborted) stop();
				else this.#end.signal.addEventListener("abort", stop, { once: true });
			});
		} catch (error) {
			if (this.#end.signal.aborted) {
				log("information", `Stop requested while Python requirements install task '${id}' is in flight`);
			} else {
				const { code, message } = toDbError(error);
				log("error", `Python requirements install task '${id}' failed: error_code=${code} error_message='${message}'`);
			}
			return false;
		}
		this.#remember(packages.folder!, digest);
		log("information", `Successfully applied Python requirements from '${url}' (digest ${digest})`);
		return true;
	}

	#applied(folder: string): string | undefined {
		const { existsSync, readFileSync } = nodeModule("node:fs")!;
		const path = `${folder}/${MARKER}`;
		return existsSync(path) ? readFileSync(path, "latin1").split("\n", 1)[0] : undefined;
	}

	#remember(folder: string, digest: string): void {
		const { mkdirSync, renameSync, writeFileSync } = nodeModule("node:fs")!;
		const path = `${folder}/${MARKER}`;
		mkdirSync(folder, { recursive: true });
		writeFileSync(`${path}.tmp`, `${digest}\n`);
		renameSync(`${path}.tmp`, path);
	}
}
