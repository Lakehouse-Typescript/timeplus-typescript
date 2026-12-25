/** A terminal with a screen for programs that talk to people. It needs the program `script` of Linux, which has a terminal to give. */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { widthOf } from "../src/client/screen.ts";

export const ROWS = 45;
export const COLUMNS = 110;

interface Cell {
	/** Empty behind a wide character. */
	readonly character: string;
	readonly style: string;
}

const blank: Cell = { character: " ", style: "" };
const blankLine = (): Cell[] => Array<Cell>(COLUMNS).fill(blank);

/** The escape sequences that clients write, as xterm understands them. */
class Screen {
	lines = Array.from({ length: ROWS }, blankLine);
	row = 0;
	column = 0;
	#style = new Map<string, string>();

	put(character: string): void {
		const width = widthOf(character);
		if (width === 0) return;
		if (this.column + width > COLUMNS) {
			this.column = 0;
			this.#nextLine();
		}
		const line = this.lines[this.row]!;
		line[this.column] = { character, style: [...this.#style.values()].sort().join(" ") };
		if (width === 2) line[this.column + 1] = { character: "", style: "" };
		this.column += width;
	}

	#nextLine(): void {
		if (this.row < ROWS - 1) this.row++;
		else this.lines = [...this.lines.slice(1), blankLine()];
	}

	control(character: string): void {
		if (character === "\r") this.column = 0;
		if (character === "\n") this.#nextLine();
		if (character === "\b") this.column = Math.max(0, this.column - 1);
		if (character === "\t") this.column = Math.min(COLUMNS - 1, (this.column | 7) + 1);
	}

	sequence(numbers: readonly number[], letter: string): void {
		const [first = 0, second = 0] = numbers;
		const count = Math.max(1, first);
		// Behind the last column there is a place for the cursor, from which it moves as if it were on that column.
		const column = Math.min(this.column, COLUMNS - 1);
		const clear = (row: number, from: number, to: number): void => void this.lines[row]!.fill(blank, from, to);
		const moves: Readonly<Record<string, () => void>> = {
			A: () => this.#moveTo(this.row - count, column),
			B: () => this.#moveTo(this.row + count, column),
			C: () => this.#moveTo(this.row, column + count),
			D: () => this.#moveTo(this.row, column - count),
			G: () => this.#moveTo(this.row, count - 1),
			H: () => this.#moveTo(count - 1, Math.max(1, second) - 1),
			J: () => {
				if (first === 0) clear(this.row, this.column, COLUMNS);
				for (let row = first === 0 ? this.row + 1 : 0; row < ROWS; row++) clear(row, 0, COLUMNS);
			},
			K: () => clear(this.row, first === 0 ? this.column : 0, first === 1 ? column + 1 : COLUMNS),
			m: () => this.#setStyle(numbers),
		};
		moves[letter]?.();
	}

	#moveTo(row: number, column: number): void {
		this.row = Math.min(ROWS - 1, Math.max(0, row));
		this.column = Math.min(COLUMNS - 1, Math.max(0, column));
	}

	#setStyle(numbers: readonly number[]): void {
		if (numbers.length === 0) this.#style.clear();
		for (let i = 0; i < numbers.length; i++) {
			const number = numbers[i]!;
			if (number === 0) this.#style.clear();
			else if (number === 22) this.#style.delete("bold");
			else if (number === 24) this.#style.delete("line");
			else if (number === 27) this.#style.delete("swapped");
			else if (number === 39) this.#style.delete("colour");
			else if (number === 1) this.#style.set("bold", "bold");
			else if (number === 4) this.#style.set("line", "line");
			else if (number === 7) this.#style.set("swapped", "swapped");
			else if (number === 38 || number === 48) {
				this.#style.set(number === 38 ? "colour" : "ground", `${number}:${numbers[i + 2]}`);
				i += 2;
			} else if (number >= 90) this.#style.set("colour", `38:${number - 82}`);
			else if (number >= 30 && number < 38) this.#style.set("colour", `38:${number - 30}`);
		}
	}
}

export class Terminal {
	readonly #child: ChildProcess;
	readonly #screen = new Screen();
	readonly #decoder = new TextDecoder();
	#rest = "";
	#last = performance.now();
	/** True as soon as the program has ended. */
	hasEnded = false;

	/** Runs a command, given in the language of the shell, in a folder which is its home too. */
	constructor(command: string, home: string, env: Readonly<Record<string, string>> = {}) {
		mkdirSync(home, { recursive: true });
		const start = `stty rows ${ROWS} cols ${COLUMNS}; exec ${command}`;
		this.#child = spawn("script", ["-qfec", start, "/dev/null"], {
			cwd: home,
			env: { PATH: process.env.PATH, HOME: home, TERM: "xterm", SHELL: "/bin/sh", LANG: "C.UTF-8", ...env },
			stdio: ["pipe", "pipe", "ignore"],
		});
		this.#child.stdout!.on("data", (bytes: Buffer) => this.#read(this.#decoder.decode(bytes, { stream: true })));
		this.#child.stdin!.on("error", () => {});
		this.#child.on("exit", () => {
			this.hasEnded = true;
		});
	}

	#read(text: string): void {
		this.#last = performance.now();
		const all = this.#rest + text;
		// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what these sequences begin with
		const pieces = /\x1b\[([?>=]?)([\d;]*)([@-~])|\x1b[()].|\x1b[^[()]|[\0-\x1f\x7f]|[^\0-\x1f\x7f]/gu;
		let end = 0;
		for (const piece of all.matchAll(pieces)) {
			// The beginning of a sequence whose end has not come yet.
			if (piece[0] === "\x1b") break;
			end = piece.index + piece[0].length;
			const [whole, mark, numbers, letter] = piece;
			if (letter === "n") this.send(`\x1b[${this.#screen.row + 1};${Math.min(this.#screen.column, COLUMNS - 1) + 1}R`);
			else if (letter && mark === "") this.#screen.sequence(numbers ? numbers.split(";").map(Number) : [], letter);
			else if (whole.length === 1 && whole < " ") this.#screen.control(whole);
			else if (!whole.startsWith("\x1b")) this.#screen.put(whole);
		}
		this.#rest = all.slice(end);
	}

	send(keys: string): void {
		if (!this.hasEnded) this.#child.stdin!.write(keys);
	}

	/** Waits until nothing has come for some milliseconds. */
	async wait(quiet: number, most = 12_000): Promise<void> {
		const begin = performance.now();
		this.#last = begin;
		while (!this.hasEnded && performance.now() - this.#last < quiet && performance.now() - begin < most) {
			await new Promise((done) => setTimeout(done, 20));
		}
	}

	/** The lines without the empty ones at the end, but with that of the cursor. */
	get lines(): string[] {
		const lines = this.#screen.lines.map((line) =>
			line
				.map((cell) => cell.character)
				.join("")
				.trimEnd(),
		);
		const last = lines.findLastIndex((line) => line !== "");
		return lines.slice(0, Math.max(last, this.#screen.row) + 1);
	}

	/** Which characters of each line are not plain. */
	get styles(): string[] {
		return this.#screen.lines.map((line) =>
			line.flatMap(({ character, style }, i) => (character.trim() !== "" && style !== "" ? [`${i}:${character}:${style}`] : [])).join(" "),
		);
	}

	get cursor(): readonly [row: number, column: number] {
		return [this.#screen.row, Math.min(this.#screen.column, COLUMNS - 1)];
	}

	async close(): Promise<void> {
		if (this.hasEnded) return;
		const ended = new Promise((done) => this.#child.once("exit", done));
		this.#child.kill("SIGKILL");
		await ended;
	}
}
