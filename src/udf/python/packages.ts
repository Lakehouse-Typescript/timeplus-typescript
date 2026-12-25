import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import type { ErrorCodeName } from "../../common/error-codes.ts";
import { DbError } from "../../common/errors.ts";
import { nodeModule } from "../../common/node.ts";
import { randomUuid } from "../../common/uuid.ts";

/** Packages for functions in Python, which `pip` gets and removes. */

export interface PythonInstallation {
	/** The interpreter. */
	readonly command: string;
	/** Where packages are kept, instead of the folder that Python has for this user. */
	readonly folder?: string | undefined;
}

/** Where `pip` looks for packages, if not where it usually does. */
export interface PackageIndexes {
	readonly indexUrl?: string | undefined;
	readonly extraIndexUrls?: readonly string[] | undefined;
}

/** What `SYSTEM INSTALL PYTHON PACKAGE` asks for: one package, or a list of them in the form of `requirements.txt`. */
export interface WantedPackages extends PackageIndexes {
	readonly name?: string;
	readonly version?: string;
	readonly requirements?: string;
}

export interface PythonPackage {
	readonly name: string;
	readonly version: string;
}

/** One thing that `pip` had to do. */
export interface PackageTask {
	readonly id: string;
	/** The name of the package, or `requirements.txt`. */
	readonly name: string;
	readonly operation: "install" | "uninstall";
	status: "Scheduled" | "Installing" | "Completed" | "Failed";
	version: string;
	error: DbError | undefined;
	/** Milliseconds since 1970. */
	readonly created: number;
	started: number | undefined;
	completed: number | undefined;
}

type Watch = (stop: () => void) => void;

/** Tasks that are remembered. */
const MOST_TASKS = 1000;

const MOST_REQUIREMENTS = 1024;
/** The name of a task for a list of packages. */
const LIST_NAME = "requirements.txt";
const INVALID_LIST = "Failed to validate requirements installation";
/** What `pip` may print. */
const LONGEST_OUTPUT = 1 << 26;

const LIST = `import importlib.metadata, json
found = [(one.name, one.version) for one in importlib.metadata.distributions()]
print(json.dumps([pair for pair in found if all(isinstance(text, str) for text in pair)]))`;
const VERSION = "import sys; print('%d.%d' % sys.version_info[:2])";

const failed = (code: ErrorCodeName, message: string): DbError => new DbError(code, message);
const refused = (message: string): DbError => failed("BAD_ARGUMENTS", message);

const trim = (text: string): string => text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");

/** Variables for a process of Python. */
export const pythonEnvironment = ({ folder }: PythonInstallation): Record<string, string> => (folder ? { PYTHONUSERBASE: folder } : {});

function checkUrl(url: string, option: string): string {
	const text = trim(url);
	if (text === "") throw refused(`Empty value is not allowed for ${option}`);
	if (text.length > 2048) throw refused(`${option} value exceeds maximum length of 2048 characters`);
	if (/[ \t\r\n]/.test(text)) throw refused(`${option} value cannot contain whitespace`);
	if (!/^https?:\/\/[^\f]+$/.test(text)) throw refused(`Invalid ${option} value '${url}'. Only http(s) URLs are supported`);
	return text;
}

/** The options of `pip` for its indexes. Throws if one of them is no address. */
export const indexOptions = ({ indexUrl = "", extraIndexUrls = [] }: PackageIndexes): string[] => [
	...(indexUrl === "" ? [] : ["--index-url", checkUrl(indexUrl, "--index-url")]),
	...extraIndexUrls.flatMap((url) => ["--extra-index-url", checkUrl(url, "--extra-index-url")]),
];

const word = "[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?";
const gap = "[ \\t\\r\\n\\f]*";
const bound = `[><=!~]+${gap}[a-zA-Z0-9._-]+`;
const extras = `\\[${gap}${word}(?:${gap},${gap}${word})*${gap}\\]`;
const specification = new RegExp(`^${word}(?:${extras})?(?:${gap}${bound}(?:${gap},${gap}${bound})*)?$`);
const forbidden = ["__pycache__", "..", "/", "\\", ":", "*", "?", '"', "|"];

function checkSpecification(text: string): void {
	if (text === "") throw refused("Package specification cannot be empty");
	if (text.length > 255) throw refused(`Package specification '${text}' exceeds maximum length of 255 characters`);
	if (!specification.test(text)) {
		throw refused(`Invalid package specification '${text}'. Must follow Python package naming conventions (PEP 508)`);
	}
	const found = forbidden.find((pattern) => text.includes(pattern));
	if (found) throw refused(`Package specification '${text}' contains forbidden pattern '${found}'`);
}

/** The name in a specification, and the same without what is in brackets. */
function namesIn(text: string): { name: string; plain: string } {
	const name = trim(text.split(/[><]|[=!~]=/, 1)[0]!);
	return { name, plain: trim(name.split("[", 1)[0]!) };
}

/** The lines of a list of packages that are not empty and no comments. */
export const effectiveLines = (requirements: string): string[] =>
	requirements
		.split("\n")
		.map(trim)
		.filter((line) => line !== "" && !line.startsWith("#"));

/** The packages in a list. Throws if there are none, or something else. */
export function requirementsIn(requirements: string): string[] {
	if (trim(requirements) === "") throw refused("Requirements text cannot be empty");
	const wanted = effectiveLines(requirements);
	for (const [i, line] of wanted.entries()) {
		if (line.startsWith("-")) {
			throw refused(`Requirements line '${line}' is not supported. Please pass index options via API fields instead`);
		}
		checkSpecification(line);
		if (i >= MOST_REQUIREMENTS) throw refused(`Requirements text exceeds maximum number of ${MOST_REQUIREMENTS} effective lines`);
	}
	if (wanted.length === 0) throw refused("Requirements text does not contain any valid package specification");
	return wanted;
}

/** Puts what is done before the text of an error. */
async function during<T>(what: string, body: () => Promise<T>): Promise<T> {
	try {
		return await body();
	} catch (error) {
		throw error instanceof DbError ? failed(error.codeName as ErrorCodeName, `${what}: ${error.message}`) : error;
	}
}

export class PythonPackages {
	readonly #python: PythonInstallation;
	/** Called when there are other packages than before. */
	readonly #onChange: () => void;
	readonly #tasks: PackageTask[] = [];
	/** Tasks come one after the other. */
	#last: Promise<void> = Promise.resolve();

	constructor(python: PythonInstallation, onChange: () => void) {
		this.#python = python;
		this.#onChange = onChange;
	}

	get tasks(): readonly PackageTask[] {
		return this.#tasks;
	}

	/** Where the packages are. */
	get folder(): string | undefined {
		return this.#python.folder;
	}

	/** Takes a task out of the list if it is done. */
	forget(id: string): void {
		const at = this.#tasks.findIndex((task) => task.id === id && task.completed !== undefined);
		if (at >= 0) this.#tasks.splice(at, 1);
	}

	/** Does something when everything before it is done. The body gives the version that is there afterwards. */
	async #inTurn(operation: PackageTask["operation"], name: string, body: () => Promise<string>, id = randomUuid()): Promise<void> {
		const task: PackageTask = {
			id,
			name,
			operation,
			status: "Scheduled",
			version: "",
			error: undefined,
			created: Date.now(),
			started: undefined,
			completed: undefined,
		};
		if (this.#tasks.length >= MOST_TASKS) this.#tasks.shift();
		this.#tasks.push(task);
		const done = this.#last.then(async () => {
			task.status = "Installing";
			task.started = Date.now();
			try {
				task.version = await body();
				task.status = "Completed";
				this.#onChange();
			} catch (error) {
				task.status = "Failed";
				if (error instanceof DbError) task.error = error;
				throw error;
			} finally {
				task.completed = Date.now();
			}
		});
		this.#last = done.catch(() => {});
		await done;
	}

	#run(args: readonly string[], watch: Watch): Promise<{ code: number; out: string; err: string }> {
		const { spawn } = nodeModule("node:child_process")!;
		return new Promise((resolve, reject) => {
			const child = spawn(this.#python.command, args, {
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, ...pythonEnvironment(this.#python) },
			});
			const texts = [child.stdout, child.stderr].map((stream) => {
				const parts: string[] = [];
				let length = 0;
				stream.setEncoding("utf8");
				stream.on("data", (text: string) => {
					length += text.length;
					if (length <= LONGEST_OUTPUT) parts.push(text);
				});
				return parts;
			});
			child.on("error", (error) => reject(failed("PYTHON_EXECUTE_ERROR", encodeUtf8(error.message))));
			child.on("close", (code) => {
				const [out, err] = texts.map((parts) => encodeUtf8(parts.join("")));
				resolve({ code: code ?? -1, out: out!, err: err! });
			});
			watch(() => child.kill());
		});
	}

	async #pip(args: readonly string[], watch: Watch): Promise<void> {
		const { code, err } = await this.#run(["-m", "pip", ...args.map(decodeUtf8)], watch);
		if (code === 0) return;
		const reason = err === "" ? "" : `, stderr: ${err}`;
		throw failed("PYTHON_PIP_ERROR", `pip command failed: ${encodeUtf8(this.#python.command)} -m pip ${args.join(" ")}${reason}`);
	}

	/** Runs with a file that has the lines. */
	async #withFile(lines: readonly string[], body: (path: string) => Promise<void>): Promise<void> {
		const { mkdtempSync, rmSync, writeFileSync } = nodeModule("node:fs")!;
		const folder = mkdtempSync(`${nodeModule("node:os")!.tmpdir()}/python-requirements-`);
		try {
			const path = `${folder}/requirements.txt`;
			writeFileSync(path, lines.map((line) => `${line}\n`).join(""));
			await body(encodeUtf8(path));
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	}

	async list(watch: Watch = () => {}): Promise<PythonPackage[]> {
		const { code, out, err } = await this.#run(["-c", LIST], watch);
		if (code !== 0) throw failed("PYTHON_EXECUTE_ERROR", `Failed to get distributions, ${err}`);
		const found = JSON.parse(decodeUtf8(out)) as [name: string, version: string][];
		return found.map(([name, version]) => ({ name: encodeUtf8(name), version: encodeUtf8(version) }));
	}

	async install(wanted: WantedPackages, watch: Watch = () => {}): Promise<void> {
		const { name = "", version = "", requirements = "" } = wanted;
		if (requirements === "" && name === "") throw refused("Python package name cannot be empty");
		const { tryOut, install } = this.#installer(indexOptions(wanted), watch);
		if (requirements !== "") {
			await this.#withFile(requirementsIn(requirements), async (path) => {
				await during("Failed to install Python package 'requirements text'", async () => {
					await during(INVALID_LIST, () => tryOut("-r", path));
					await this.#inTurn("install", LIST_NAME, () => install("-r", path).then(() => ""));
				});
			});
		} else {
			checkSpecification(name);
			if (version !== "" && !/^[a-zA-Z0-9._-]+$/.test(version)) {
				const rule = "Versions must contain only letters, numbers, dots, hyphens, and underscores";
				throw refused(`Invalid version format '${version}'. ${rule}`);
			}
			const full = version === "" ? name : `${name}==${version}`;
			checkSpecification(full);
			await during(`Failed to install Python package '${full}'`, async () => {
				await tryOut(full).catch(async (error: unknown) => {
					throw error instanceof DbError ? await this.#explained(error, full, watch) : error;
				});
				await this.#inTurn("install", namesIn(full).name, async () => {
					await install(full);
					return this.#installedVersion(full, watch);
				});
			});
		}
	}

	#installer(options: readonly string[], watch: Watch) {
		return {
			install: (...what: string[]) => this.#pip(["install", "--user", ...options, ...what], watch),
			tryOut: (...what: string[]) => this.#pip(["install", "--dry-run", "--quiet", "--user", ...options, ...what], watch),
		};
	}

	/** Installs a list of packages as a single task, with everything that can go wrong. */
	async installList(lines: readonly string[], { id, ...indexes }: PackageIndexes & { readonly id: string }, watch: Watch): Promise<void> {
		const { tryOut, install } = this.#installer(indexOptions(indexes), watch);
		const body = (path: string) => async () => {
			await during(INVALID_LIST, () => tryOut("-r", path));
			await install("-r", path);
			return "";
		};
		await this.#withFile(lines, (path) => this.#inTurn("install", LIST_NAME, body(path), id));
	}

	/** More about a package that cannot be installed. */
	async #explained(error: DbError, full: string, watch: Watch): Promise<DbError> {
		const { name } = namesIn(full);
		const isUnknown = error.message.includes("No matching distribution found");
		if (!isUnknown && !error.message.includes("Requires-Python")) return error;
		const python = (await this.#run(["-c", VERSION], watch)).out.trim();
		if (!isUnknown) {
			const advice = "Please choose a compatible version or use an older version of the package.";
			const message = `Package '${full}' requires a different Python version. Current Python: ${python}. ${advice}`;
			return failed("PYTHON_PIP_ERROR", message);
		}
		const lines = [
			`Package '${full}' version not found. Please check:`,
			"1. Package name spelling is correct",
			`2. Version exists (visit https://pypi.org/project/${name}/#history)`,
			`3. Version is compatible with Python ${python}`,
			"Common versions: use 'latest' or check PyPI for available versions",
		];
		return failed("PYTHON_PIP_ERROR", lines.join("\n"));
	}

	/** Empty if the package is not there. */
	async #installedVersion(text: string, watch: Watch): Promise<string> {
		const { code, out } = await this.#run(["-m", "pip", "show", namesIn(text).plain], watch);
		return code === 0 ? trim(/^Version:[ \t]*([^\r\n]+)/m.exec(out)?.[1] ?? "") : "";
	}

	async uninstall(name: string, watch: Watch = () => {}): Promise<void> {
		checkSpecification(name);
		const names = namesIn(name);
		await during(`Failed to uninstall Python package '${name}'`, async () => {
			if ((await this.#installedVersion(name, watch)) === "") {
				throw failed("PYTHON_PIP_ERROR", `Package '${names.name}' is not installed and cannot be uninstalled`);
			}
			await this.#inTurn("uninstall", name, () => this.#pip(["uninstall", "-y", names.plain], watch).then(() => ""));
		});
	}
}
