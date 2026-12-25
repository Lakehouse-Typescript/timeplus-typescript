import { stringToBytes } from "./bstr.ts";
import { Regex, RegexError } from "./regex/index.ts";

/** How important a message is, the most important first. `none` lets nothing through. */
export const logLevels = ["none", "fatal", "critical", "error", "warning", "notice", "information", "debug", "trace", "test"] as const;

export type LogLevel = (typeof logLevels)[number];

function tester(pattern: string): (name: string) => boolean {
	const regex = new Regex(pattern);
	return (name) => {
		const chars = stringToBytes(name);
		return regex.test(chars, 0, chars.length);
	};
}

/** Whether a message of one level goes where another one is the least important. */
export const isShown = (level: LogLevel, least: LogLevel): boolean => logLevels.indexOf(level) <= logLevels.indexOf(least);

/** The files and the console that messages are written to. They leave out the less important ones too. */
export interface LogOutputs {
	/** Takes on the level that all sources have got, or lets through what a single one says from now on. */
	follow(level: LogLevel, isForAll: boolean): void;
}

/** Decides which messages are written down. Every source of messages has a level of its own. */
export class Loggers {
	outputs: LogOutputs | undefined;
	#root: LogLevel;
	readonly #levels = new Map<string, LogLevel>();

	constructor(level: LogLevel = "trace") {
		this.#root = level;
	}

	/** Whether a message is to be written. A source that is new gets the general level. */
	isOn(level: LogLevel, source: string): boolean {
		let most = this.#levels.get(source);
		if (!most) this.#levels.set(source, (most = this.#root));
		return isShown(level, most);
	}

	/** Sources with their levels, by name. */
	list(): [name: string, level: LogLevel][] {
		return [["root", this.#root], ...[...this.#levels].sort(([a], [b]) => (a < b ? -1 : 1))];
	}

	setAll(level: LogLevel): void {
		this.#root = level;
		for (const name of this.#levels.keys()) this.#levels.set(name, level);
		this.outputs?.follow(level, true);
	}

	/**
	 * Sets the level of the source with a name, or else of all that a regular expression matches, or else of all with a match in
	 * their names. Returns false if there is none.
	 */
	set(pattern: string, level: LogLevel): boolean {
		const names = this.#levels.has(pattern) ? [pattern] : this.#matching(pattern);
		for (const name of names) {
			if (name === "root") this.#root = level;
			else this.#levels.set(name, level);
		}
		if (names.length > 0) this.outputs?.follow(level, false);
		return names.length > 0;
	}

	#matching(pattern: string): string[] {
		const names = ["root", ...this.#levels.keys()];
		try {
			const found = names.filter(tester(`^(?:${pattern})$`));
			return found.length > 0 ? found : names.filter(tester(pattern));
		} catch (error) {
			if (!(error instanceof RegexError)) throw error;
			return names.filter((name) => name !== "root" && name.includes(pattern));
		}
	}
}
