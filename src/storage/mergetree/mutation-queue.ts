import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { TimeZone } from "../../common/time-zone.ts";
import { type AlterCommand, formatNode, parseStatement } from "../../parser/index.ts";
import { settled } from "../remote-files.ts";
import type { DataPart } from "./part.ts";
import type { PartStore } from "./part-store.ts";

/** Commands of an `ALTER` that change parts. Other commands only change the definition of the table. */
const changesParts = new Set<AlterCommand["kind"]>([
	"delete",
	"update",
	"materialize_index",
	"materialize_column",
	"materialize_ttl",
	"modify_column",
	"drop_column",
	"clear_column",
	"drop_index",
	"clear_index",
	"rename_column",
]);

export interface Mutation {
	/** Parts whose blocks are all older are to be changed. */
	readonly version: number;
	readonly commands: readonly AlterCommand[];
	/** Seconds since 1970. */
	readonly created: number;
	failure: { readonly part: DataPart; readonly time: number; readonly reason: string } | undefined;
}

/** A row of `system.mutations`. */
export interface MutationStatus {
	readonly id: string;
	readonly command: string;
	readonly created: number;
	readonly version: number;
	readonly partsToDo: readonly string[];
	readonly isDone: boolean;
	readonly failedPart: string;
	readonly failTime: number;
	readonly failReason: string;
}

const prefix = "ALTER STREAM x ";

export const formatCommands = (commands: readonly AlterCommand[]): string =>
	commands
		.map((command) =>
			formatNode({ kind: "alter", object: "stream", table: "x", commands: [command] })
				.slice(prefix.length)
				.trimStart(),
		)
		.join(", ");

export function parseCommands(text: string): readonly AlterCommand[] {
	const statement = parseStatement(prefix + text);
	if (statement.kind !== "alter") throw new DbError("UNKNOWN_MUTATION_COMMAND", `Unknown mutation command type: ${statement.kind}`);
	return statement.commands;
}

const fileOf = (version: number): string => `mutation_${version}.txt`;

const escapes: Record<string, string> = { "\b": "b", "\f": "f", "\n": "n", "\r": "r", "\t": "t", "\0": "0", "'": "'", "\\": "\\" };
const escape = (text: string): string => text.replace(/[\b\f\n\r\t\0'\\]/g, (char) => `\\${escapes[char]}`);
const unescape = (text: string): string =>
	text.replace(/\\(.)/g, (_, letter: string) => Object.keys(escapes).find((char) => escapes[char] === letter) ?? letter);

/** Changes of rows that are still to be made to some parts, oldest first. Each one is kept in a file of its own. */
export class MutationQueue {
	readonly #store: PartStore;
	readonly #zone: TimeZone;
	#list: Mutation[] = [];
	#temporary = 0;

	constructor(store: PartStore) {
		this.#store = store;
		this.#zone = TimeZone.get(store.engine.timeZone);
		const { files, folder } = store;
		for (const name of files.list(folder)) {
			if (name.startsWith("tmp_mutation_")) files.remove(`${folder}/${name}`);
			else if (name.startsWith("mutation_")) this.#list.push(this.#read(name));
		}
		this.#list.sort((a, b) => a.version - b.version);
		store.reserveBlocks(this.#list.at(-1)?.version ?? 0);
	}

	get list(): readonly Mutation[] {
		return this.#list;
	}

	#read(name: string): Mutation {
		const version = Number(/^mutation_([1-9]\d*)\.txt$/.exec(name)?.[1]);
		if (!version) {
			const message = `Cannot parse mutation version from file name, expected 'mutation_<UInt64>.txt', got '${name}'`;
			throw new DbError("BAD_ARGUMENTS", message);
		}
		const text = bytesToString(this.#store.files.read(`${this.#store.folder}/${name}`));
		const found = /^format version: 1\ncreate time: (\d+)-(\d+)-(\d+) (\d+):(\d+):(\d+)\ncommands: ([^\n]*)\n/.exec(text);
		if (!found) throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot parse the mutation in ${name}`);
		const [year, month, day, hour, minute, second] = found.slice(1, 7).map(Number) as [number, number, number, number, number, number];
		const created = this.#zone.makeTime(year, month, day, hour, minute, second);
		return { version, created, commands: parseCommands(unescape(found[7]!)), failure: undefined };
	}

	/** Writes a mutation down and gives it the next number. It counts at once, but the file is only safe when this is done. */
	async add(commands: readonly AlterCommand[]): Promise<Mutation> {
		const { files, folder } = this.#store;
		const created = Math.floor(Date.now() / 1000);
		const local = new Date((created + this.#zone.offsetAt(created)) * 1000).toISOString().slice(0, 19).replace("T", " ");
		const text = escape(formatCommands(commands.filter(({ kind }) => changesParts.has(kind))));
		const temporary = `${folder}/tmp_mutation_${++this.#temporary}.txt`;
		files.write(temporary, stringToBytes(`format version: 1\ncreate time: ${local}\ncommands: ${text}\n`), { sync: true });
		const version = this.#store.nextBlock();
		files.rename(temporary, `${folder}/${fileOf(version)}`);
		const mutation: Mutation = { version, created, commands, failure: undefined };
		this.#list = [...this.#list, mutation];
		this.#store.log("information", `Added mutation: ${fileOf(version)}`);
		await settled([{ files, path: temporary }]);
		return mutation;
	}

	#remove(gone: ReadonlySet<Mutation>): void {
		this.#list = this.#list.filter((mutation) => !gone.has(mutation));
		for (const { version } of gone) this.#store.files.remove(`${this.#store.folder}/${fileOf(version)}`);
	}

	/** The last mutation that a part has gone through; 0 for none. */
	versionOf(part: DataPart): number {
		const { dataVersion } = part.name;
		return this.#list.findLast(({ version }) => version <= dataVersion)?.version ?? 0;
	}

	/** Mutations that a part has not gone through yet. */
	waitingFor(part: DataPart): readonly Mutation[] {
		const { dataVersion } = part.name;
		return this.#list.filter(({ version }) => version > dataVersion);
	}

	/** New names of columns that a part has under older ones, by mutations up to `last`. */
	renamesFor(part: DataPart, last = Number.POSITIVE_INFINITY): ReadonlyMap<string, string> {
		const renames = new Map<string, string>();
		for (const { version, commands } of this.waitingFor(part)) {
			if (version > last) break;
			for (const command of commands) {
				if (command.kind !== "rename_column") continue;
				const [from, to] = [command.name.parts.join("."), command.to.parts.join(".")];
				renames.set(to, renames.get(from) ?? from);
				renames.delete(from);
			}
		}
		return renames;
	}

	find(version: number): Mutation | undefined {
		return this.#list.find((mutation) => mutation.version === version);
	}

	/** Notes that mutations up to `last` have failed for a part, or that they worked. */
	report(part: DataPart, last: number, reason?: string): void {
		for (const mutation of this.waitingFor(part)) {
			if (mutation.version > last) break;
			if (reason !== undefined) mutation.failure = { part, time: Math.floor(Date.now() / 1000), reason };
			else if (mutation.failure && part.name.contains(mutation.failure.part.name)) mutation.failure = undefined;
		}
	}

	/** Whether all parts have gone through a mutation. Throws if it failed or is not there any more. */
	isDone(version: number): boolean {
		const mutation = this.find(version);
		if (!mutation) throw new DbError("UNFINISHED", `Mutation ${fileOf(version)} was killed`);
		const waiting = this.#store.parts.active.find(({ name }) => name.dataVersion < version);
		if (!waiting) return true;
		const { failure } = mutation;
		if (!failure) return false;
		const same = this.waitingFor(waiting).filter((other) => other === mutation || other.failure?.reason === failure.reason);
		const ids = same.map((other) => fileOf(other.version)).sort();
		throw new DbError(
			"UNFINISHED",
			`Exception happened during execution of mutation${ids.length > 1 ? "s" : ""} '${ids.join(", ")}' with part '${failure.part.name}' reason: '${failure.reason}'. This error maybe retryable or not. In case of unretryable error, mutation can be killed with KILL MUTATION query`,
		);
	}

	/** Gives up on a mutation. Returns false if there is none of this name. */
	kill(id: string): boolean {
		const mutation = this.#list.find(({ version }) => fileOf(version) === id);
		if (mutation) this.#remove(new Set([mutation]));
		return mutation !== undefined;
	}

	/** Forgets mutations that all parts have gone through, except for the last `keep`. */
	clearDone(keep: number): number {
		const oldest = this.#store.parts.active.reduce((least, { name }) => Math.min(least, name.dataVersion), Number.POSITIVE_INFINITY);
		const done = this.#list.filter(({ version }) => version <= oldest);
		const gone = new Set(done.slice(0, Math.max(0, done.length - keep)));
		if (gone.size > 0) this.#remove(gone);
		return gone.size;
	}

	/** One row for each command of each mutation. */
	statuses(): MutationStatus[] {
		const parts = [...this.#store.parts.active].sort((a, b) => a.name.dataVersion - b.name.dataVersion);
		return this.#list.flatMap(({ version, commands, created, failure }) => {
			const partsToDo = parts.filter(({ name }) => name.dataVersion < version).map(({ name }) => name.toString());
			return commands.map((command) => ({
				id: fileOf(version),
				command: formatCommands([command]),
				created,
				version,
				partsToDo,
				isDone: partsToDo.length === 0,
				failedPart: failure?.part.name.toString() ?? "",
				failTime: failure?.time ?? 0,
				failReason: failure?.reason ?? "",
			}));
		});
	}
}
