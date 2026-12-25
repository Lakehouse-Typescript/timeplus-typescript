import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitKeypressEvents, type Interface, type Key } from "node:readline";
import { highlight, isFinished } from "./highlight.ts";
import type { History } from "./history.ts";
import { LineEditor } from "./line-editor.ts";
import { type Output, Screen, widthOf } from "./screen.ts";
import { commonBeginning, type Suggestions, tableOf } from "./suggestions.ts";

/** Asks for text in a terminal, with the keys of other command lines. */

/** Where the keys come from. */
export interface KeyInput extends NodeJS.ReadableStream {
	readonly isTTY?: boolean;
	setRawMode?(isRaw: boolean): unknown;
}

export interface PromptOptions {
	readonly input: KeyInput;
	readonly output: Output;
	readonly history: History;
	readonly suggestions: Suggestions;
	readonly isColoured: boolean;
	/** Enter only ends a text that has a semicolon at its end. */
	readonly isMultiline: boolean;
}

/** `line` is undefined at the end of the input, `isAborted` if the user does not want what is written. */
export type Answer = { readonly line: string | undefined; readonly isAborted: boolean };

/** More words than this are only shown if the user wants to see them. */
const MANY_WORDS = 100;
const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";

function nameOf({ name, ctrl, meta, sequence = "" }: Key): string {
	const plain = name ?? (sequence.startsWith("\x1b") ? sequence.slice(1) : sequence);
	return `${ctrl ? "C-" : ""}${meta ? "M-" : ""}${plain}`;
}

/** What to do with a key now; true if this goes on with the next one. */
type Mode = (key: string, text: string | undefined) => boolean;

export class Prompt {
	readonly #options: PromptOptions;
	readonly #screen: Screen;
	/** Keys that came before somebody asked for them. */
	readonly #waiting: { key: string; text: string | undefined }[] = [];
	/** What was cut out, also in earlier texts. */
	readonly #killed: string[][] = [];
	#editor: LineEditor;
	#prompt = "";
	#mode: Mode | undefined;
	#done: ((answer: Answer) => void) | undefined;
	#needsDrawing = false;
	#isEscaped = false;

	constructor(options: PromptOptions) {
		this.#options = options;
		this.#screen = new Screen(options.output);
		this.#editor = new LineEditor(options.history, this.#killed);
		// A single escape waits for this long for what comes behind it.
		emitKeypressEvents(options.input, { escapeCodeTimeout: 500 } as unknown as Interface);
	}

	/** Takes the terminal. */
	open(): void {
		const { input } = this.#options;
		input.on("keypress", this.#onKey);
		input.on("end", this.#onEnd);
		process.on("SIGCONT", this.#resume);
		(this.#options.output as NodeJS.WriteStream).on?.("resize", this.#draw);
		this.#resume();
		input.resume();
	}

	/** Gives the terminal back. */
	close(): void {
		const { input, output } = this.#options;
		input.off("keypress", this.#onKey);
		input.off("end", this.#onEnd);
		process.off("SIGCONT", this.#resume);
		(output as NodeJS.WriteStream).off?.("resize", this.#draw);
		input.pause();
		this.#screen.write(PASTE_OFF);
		input.setRawMode?.(false);
	}

	/** True if there are keys already that nobody has asked for, as after more than one line was put in at once. */
	get hasMore(): boolean {
		return this.#waiting.length > 0;
	}

	/** Lets the user write until Enter. */
	async read(prompt: string): Promise<Answer> {
		this.#prompt = prompt;
		this.#editor = new LineEditor(this.#options.history, this.#killed);
		this.#mode = undefined;
		this.#screen.start();
		const answer = new Promise<Answer>((done) => {
			this.#done = done;
		});
		this.#draw();
		while (this.#done && this.#waiting.length > 0) {
			const { key, text } = this.#waiting.shift()!;
			this.#press(key, text);
		}
		return await answer;
	}

	#resume = (): void => {
		this.#options.input.setRawMode?.(true);
		this.#screen.write(PASTE_ON);
		if (!this.#done) return;
		this.#screen.start();
		this.#draw();
	};

	#onEnd = (): void => this.#finish({ line: undefined, isAborted: false });

	#onKey = (text: string | undefined, key: Key): void => {
		let name = nameOf(key);
		if (this.#isEscaped && !name.startsWith("M-")) name = `M-${name}`;
		this.#isEscaped = name === "M-escape" || name === "escape";
		if (this.#isEscaped) return;
		if (this.#done) this.#press(name, text);
		else this.#waiting.push({ key: name, text });
	};

	#finish(answer: Answer): void {
		const done = this.#done;
		this.#done = undefined;
		done?.(answer);
	}

	/** Draws once for all keys that come together. */
	#drawSoon(): void {
		if (this.#needsDrawing) return;
		this.#needsDrawing = true;
		queueMicrotask(() => {
			const isNeeded = this.#needsDrawing && this.#done && !this.#mode;
			this.#needsDrawing = false;
			if (isNeeded) this.#draw();
		});
	}

	#draw = (): void => {
		this.#needsDrawing = false;
		const { characters, cursor } = this.#editor;
		this.#screen.draw(this.#prompt, characters, cursor, this.#options.isColoured ? highlight(characters) : undefined);
	};

	/** Leaves the text where it is and goes to the line behind it. */
	#leave(addition = ""): void {
		const { characters } = this.#editor;
		const styles = this.#options.isColoured ? highlight(characters) : undefined;
		const all = characters.concat(Array.from(addition));
		this.#needsDrawing = false;
		this.#screen.draw(this.#prompt, all, all.length, styles);
		this.#screen.write("\r\n");
		this.#screen.start();
	}

	#press(key: string, text: string | undefined): void {
		const mode = this.#mode;
		if (mode) {
			if (mode(key, text)) return;
			this.#mode = undefined;
			this.#drawSoon();
			return;
		}
		const editor = this.#editor;
		const command = this.#commands[key];
		if (command) {
			editor.endStep();
			command();
		} else if (key === "C-d" && editor.characters.length === 0) this.#onEnd();
		else if (!editor.press(key)) {
			editor.endStep();
			if (text !== undefined && !key.startsWith("C-") && !key.startsWith("M-")) editor.insert(text);
		}
		if (this.#done && !this.#mode) this.#drawSoon();
	}

	readonly #commands: Readonly<Record<string, () => void>> = {
		return: () => this.#enter(),
		enter: () => this.#enter(),
		"C-c": () => {
			this.#leave("^C");
			this.#finish({ line: undefined, isAborted: true });
		},
		"C-l": () => this.#screen.clear(),
		"C-r": () => this.#search(-1),
		"C-s": () => this.#search(1),
		"C-v": () => {
			this.#mode = (_, text) => {
				this.#editor.insert(text ?? "");
				return false;
			};
		},
		"C-z": () => {
			if (process.platform === "win32") return;
			this.#leave();
			this.#options.input.setRawMode?.(false);
			process.kill(process.pid, "SIGTSTP");
		},
		tab: () => this.#complete(),
		"paste-start": () => {
			let pasted = "";
			this.#mode = (key, text) => {
				if (key === "paste-end") {
					this.#editor.insert(pasted.replace(/\r\n?/g, "\n"));
					return false;
				}
				pasted += text ?? "";
				return true;
			};
		},
		"M-e": () => this.#edit(),
		"M-#": () => {
			const { text } = this.#editor;
			this.#editor.set(text.includes("\n") ? `/* ${text} */` : `-- ${text}`);
			this.#enter(true);
		},
	};

	#enter(isWhole = false): void {
		const { isMultiline, isColoured } = this.#options;
		const { text } = this.#editor;
		if (!isWhole && isMultiline && isColoured && !isFinished(text)) {
			this.#editor.insert("\n");
			return;
		}
		this.#leave();
		this.#finish({ line: text, isAborted: false });
	}

	/** Lets an editor of the user change the text. */
	#edit(): void {
		const { input } = this.#options;
		const folder = mkdtempSync(join(tmpdir(), "proton_query_"));
		const path = join(folder, "query.sql");
		try {
			writeFileSync(path, this.#editor.text);
			input.setRawMode?.(false);
			const { status } = spawnSync(process.env.EDITOR || "vim", [path], { stdio: "inherit" });
			if (status === 0) this.#editor.set(readFileSync(path, "utf8").replace(/\n$/, ""));
		} finally {
			rmSync(folder, { recursive: true, force: true });
			this.#resume();
		}
	}

	/** Finds queries of earlier times while the user writes a part of them. */
	#search(direction: 1 | -1): void {
		const editor = this.#editor;
		const goBack = editor.keep();
		let by = direction;
		let wanted = "";
		let place = editor.place;
		const show = (): void => {
			const start = `(${by < 0 ? "reverse-" : ""}i-search)\`${wanted}': `;
			this.#screen.draw(start, editor.characters, editor.cursor, undefined);
		};
		const find = (from: number): void => {
			const found = wanted === "" ? undefined : editor.find(wanted, from, by);
			if (!found) goBack();
			else {
				editor.goTo(found.place);
				editor.cursor = found.at;
				place = found.place;
			}
		};
		show();
		this.#mode = (key, text) => {
			if (key === "C-c" || key === "C-g") {
				goBack();
				return false;
			}
			if (key === "C-r" || key === "C-s") {
				by = key === "C-r" ? -1 : 1;
				find(place + by);
			} else if (key === "backspace") {
				wanted = Array.from(wanted).slice(0, -1).join("");
				find(place);
			} else if (text !== undefined && !/^[CM]-/.test(key) && text >= " " && text !== "\x7f") {
				wanted += text;
				find(place);
			} else {
				// Any other key takes what was found and does what it always does.
				this.#mode = undefined;
				this.#press(key, text);
				return true;
			}
			show();
			return true;
		};
	}

	/** Writes the rest of a word, or shows the words that it can become. */
	#complete(): void {
		const editor = this.#editor;
		const { word } = editor;
		const words = this.#options.suggestions.startingWith(word);
		if (words.length === 0) return;
		const common = commonBeginning(words);
		if (words.length === 1) {
			editor.replaceWord(words[0]!);
			return;
		}
		if (common.length > word.length) {
			// The rest is written as in a word that has begun like this, if there is one.
			const same = words.find((one) => one.startsWith(word)) ?? common;
			editor.insert(same.slice(word.length, common.length));
			return;
		}
		const { characters, cursor } = editor;
		this.#screen.draw(this.#prompt, characters, characters.length, this.#options.isColoured ? highlight(characters) : undefined);
		this.#screen.write("\r\n");
		this.#screen.start();
		editor.cursor = cursor;
		if (words.length <= MANY_WORDS) {
			this.#list(words, common.length);
			return;
		}
		this.#screen.write(`Display all ${words.length} possibilities? (y or n)`);
		this.#mode = (key) => {
			if (key === "y" || key === "Y") {
				this.#screen.write("\r\n");
				this.#mode = undefined;
				this.#list(words, common.length);
				if (!this.#mode) this.#draw();
				return true;
			}
			if (key !== "n" && key !== "N" && key !== "C-c") return true;
			this.#screen.write("\r\n");
			return false;
		};
	}

	/** Shows words, as many as the terminal has room for at once. */
	#list(words: readonly string[], common: number): void {
		const { columns, rows = 24 } = { columns: this.#screen.columns, rows: this.#options.output.rows };
		const lines = tableOf(words, columns).map((line) =>
			this.#options.isColoured
				? line.map((word) => `\x1b[1;35m${word.slice(0, common)}\x1b[0m${word.slice(common)}`).join("")
				: line.join(""),
		);
		let next = 0;
		const more = (count: number): boolean => {
			this.#screen.write(
				`\r\x1b[K${lines
					.slice(next, next + count)
					.map((line) => `${line}\r\n`)
					.join("")}`,
			);
			next += count;
			if (next < lines.length) this.#screen.write("--More--");
			return next < lines.length;
		};
		if (!more(rows - 1)) return;
		this.#mode = (key) => {
			if (key === "space" || key === "y" || key === "Y") return more(rows - 1);
			if (key === "return" || key === "enter") return more(1);
			if (!["q", "Q", "n", "N", "C-c", "C-d"].includes(key)) return true;
			this.#screen.write(`\r${" ".repeat(widthOf("--More--"))}\r`);
			return false;
		};
	}
}
