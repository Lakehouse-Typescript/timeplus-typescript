import type { History } from "./history.ts";
import { isBreak } from "./suggestions.ts";

/** The text that is being written and what the keys do to it. It may have several lines. */

const isSpace = (character: string): boolean => /\s/.test(character);

/** What the last key did, for keys that go on with it. */
type Step = "kill" | "yank" | "argument" | "other";

export class LineEditor {
	/** One element for each character of Unicode. */
	characters: readonly string[] = [];
	cursor = 0;
	readonly #history: History;
	/** Texts that were cut out, the last one at the end. */
	readonly #killed: string[][];
	#yanked = { start: 0, index: 0 };
	#step: Step = "other";
	#nextStep: Step = "other";
	#overwrites = false;
	/** Where in the history we are; behind the last entry is the text that is new. */
	#place: number;
	#draft: readonly string[] = [];
	/** What a search through the history looks for. */
	#beginning: string | undefined;
	#argument = { entry: 0, start: 0 };

	/** `killed` is there for editors that come one after the other. */
	constructor(history: History, killed: string[][] = []) {
		this.#history = history;
		this.#killed = killed;
		this.#place = history.entries.length;
	}

	get text(): string {
		return this.characters.join("");
	}

	/** Replaces everything, with the cursor at the end. */
	set(text: string): void {
		this.characters = Array.from(text);
		this.cursor = this.characters.length;
	}

	/** Gives something that brings back what is there now. */
	keep(): () => void {
		const { characters, cursor } = this;
		const place = this.#place;
		return () => {
			Object.assign(this, { characters, cursor });
			this.#place = place;
		};
	}

	#replace(from: number, to: number, characters: readonly string[]): void {
		this.characters = this.characters.slice(0, from).concat(characters, this.characters.slice(to));
		this.cursor = from + characters.length;
	}

	insert(text: string): void {
		const added = Array.from(text);
		const isOver = this.#overwrites && added.length === 1 && (this.characters[this.cursor] ?? "\n") !== "\n";
		this.#replace(this.cursor, this.cursor + (isOver ? 1 : 0), added);
	}

	/** Puts text in the place of the word before the cursor. */
	replaceWord(text: string): void {
		this.#replace(this.wordStart, this.cursor, Array.from(text));
	}

	/** Where the word begins that ends at the cursor. */
	get wordStart(): number {
		let at = this.cursor;
		while (at > 0 && !isBreak(this.characters[at - 1]!)) at--;
		return at;
	}

	get word(): string {
		return this.characters.slice(this.wordStart, this.cursor).join("");
	}

	/** Does what a key is for. False if it is for nothing here. */
	press(key: string): boolean {
		const action = LineEditor.#actions[key];
		if (!action) return false;
		this.#nextStep = "other";
		action(this);
		this.#step = this.#nextStep;
		if (key !== "M-p" && key !== "M-n") this.#beginning = undefined;
		return true;
	}

	/** Other keys than those of {@link press} end what belongs together, too. */
	endStep(): void {
		this.#step = "other";
		this.#beginning = undefined;
	}

	#lineStart(at: number): number {
		return at === 0 ? 0 : this.characters.lastIndexOf("\n", at - 1) + 1;
	}

	#lineEnd(at: number): number {
		const end = this.characters.indexOf("\n", at);
		return end < 0 ? this.characters.length : end;
	}

	#wordLeft(isEnd: (character: string) => boolean): number {
		const { characters } = this;
		let at = this.cursor;
		while (at > 0 && isEnd(characters[at - 1]!)) at--;
		while (at > 0 && !isEnd(characters[at - 1]!)) at--;
		return at;
	}

	#wordRight(): number {
		const { characters } = this;
		let at = this.cursor;
		while (at < characters.length && isBreak(characters[at]!)) at++;
		while (at < characters.length && !isBreak(characters[at]!)) at++;
		return at;
	}

	#kill(from: number, to: number): void {
		const isBefore = from < this.cursor;
		const part = this.characters.slice(from, to);
		this.#nextStep = "kill";
		if (part.length === 0) return;
		this.#replace(from, to, []);
		const last = (this.#step === "kill" && this.#killed.pop()) || [];
		this.#killed.push(isBefore ? part.concat(last) : last.concat(part));
	}

	/** Changes the letters of the word behind the cursor. */
	#changeWord(change: (letter: string, isFirst: boolean) => string): void {
		const end = this.#wordRight();
		let isFirst = true;
		const changed = this.characters.slice(this.cursor, end).map((character) => {
			if (isBreak(character)) return character;
			const letter = change(character, isFirst);
			isFirst = false;
			return letter;
		});
		this.#replace(this.cursor, end, changed);
	}

	/** Moves by a line; false if there is none. */
	#moveLine(by: 1 | -1): boolean {
		const start = this.#lineStart(this.cursor);
		const column = this.cursor - start;
		if (by < 0) {
			if (start === 0) return false;
			this.cursor = Math.min(this.#lineStart(start - 1) + column, start - 1);
			return true;
		}
		const end = this.#lineEnd(this.cursor);
		if (end === this.characters.length) return false;
		this.cursor = Math.min(end + 1 + column, this.#lineEnd(end + 1));
		return true;
	}

	/** Shows an entry of the history. */
	goTo(place: number): void {
		const { entries } = this.#history;
		if (place < 0 || place > entries.length || place === this.#place) return;
		if (this.#place === entries.length) this.#draft = this.characters;
		this.#place = place;
		this.set(entries[place] ?? this.#draft.join(""));
	}

	/** The next entry that begins as the text does up to the cursor. */
	#goToSame(by: 1 | -1): void {
		const { entries } = this.#history;
		this.#beginning ??= this.characters.slice(0, this.cursor).join("");
		for (let place = this.#place + by; place >= 0 && place < entries.length; place += by) {
			if (!entries[place]!.startsWith(this.#beginning) || entries[place] === this.text) continue;
			this.goTo(place);
			return;
		}
	}

	/** The entry with this text in it that comes next from `place` on. */
	find(text: string, place: number, by: 1 | -1): { place: number; at: number } | undefined {
		const { entries } = this.#history;
		for (let next = Math.min(place, entries.length - 1); next >= 0 && next < entries.length; next += by) {
			const at = entries[next]!.indexOf(text);
			if (at >= 0) return { place: next, at: Array.from(entries[next]!.slice(0, at)).length };
		}
		return undefined;
	}

	get place(): number {
		return this.#place;
	}

	/** Puts the last word of the query before; again, that of the one before it. */
	#yankArgument(): void {
		const { entries } = this.#history;
		const goesOn = this.#step === "argument";
		const entry = goesOn ? this.#argument.entry - 1 : entries.length - 1;
		const start = goesOn ? this.#argument.start : this.cursor;
		this.#nextStep = "argument";
		if (entry < 0) return;
		const words = entries[entry]!.split(/\s+/).filter((word) => word !== "");
		this.#replace(start, this.cursor, Array.from(words.at(-1) ?? ""));
		this.#argument = { entry, start };
	}

	#yank(index: number, start: number): void {
		const { length } = this.#killed;
		if (length === 0) return;
		const chosen = ((index % length) + length) % length;
		this.#replace(start, this.cursor, this.#killed[chosen]!);
		this.#yanked = { start, index: chosen };
		this.#nextStep = "yank";
	}

	#moveTo(at: number): void {
		this.cursor = Math.min(Math.max(at, 0), this.characters.length);
	}

	/** What each key does: `C-` stands for control, `M-` for alt or escape. */
	static readonly #actions: Record<string, (editor: LineEditor) => void> = {};

	static {
		const add = (keys: string, action: (editor: LineEditor) => void): void => {
			for (const key of keys.split(" ")) LineEditor.#actions[key] = action;
		};
		add("left C-b", (editor) => editor.#moveTo(editor.cursor - 1));
		add("right C-f", (editor) => editor.#moveTo(editor.cursor + 1));
		add("C-left M-left M-b", (editor) => editor.#moveTo(editor.#wordLeft(isBreak)));
		add("C-right M-right M-f", (editor) => editor.#moveTo(editor.#wordRight()));
		add("home C-a", (editor) => editor.#moveTo(editor.#lineStart(editor.cursor)));
		add("end C-e", (editor) => editor.#moveTo(editor.#lineEnd(editor.cursor)));
		add("up", (editor) => {
			if (!editor.#moveLine(-1)) editor.goTo(editor.#place - 1);
		});
		add("down", (editor) => {
			if (!editor.#moveLine(1)) editor.goTo(editor.#place + 1);
		});
		add("C-p", (editor) => editor.goTo(editor.#place - 1));
		add("C-n", (editor) => editor.goTo(editor.#place + 1));
		add("M-< pageup", (editor) => editor.goTo(0));
		add("M-> pagedown", (editor) => editor.goTo(editor.#history.entries.length));
		add("M-p", (editor) => editor.#goToSame(-1));
		add("M-n", (editor) => editor.#goToSame(1));
		add("backspace C-h", (editor) => {
			if (editor.cursor > 0) editor.#replace(editor.cursor - 1, editor.cursor, []);
		});
		add("delete C-d", (editor) => editor.#replace(editor.cursor, editor.cursor + 1, []));
		add("insert", (editor) => {
			editor.#overwrites = !editor.#overwrites;
		});
		add("M-return M-enter", (editor) => editor.insert("\n"));
		add("C-k", (editor) => {
			const end = editor.#lineEnd(editor.cursor);
			editor.#kill(editor.cursor, end === editor.cursor ? editor.characters.length : end);
		});
		add("C-u", (editor) => {
			const start = editor.#lineStart(editor.cursor);
			editor.#kill(start === editor.cursor ? 0 : start, editor.cursor);
		});
		add("C-w", (editor) => editor.#kill(editor.#wordLeft(isSpace), editor.cursor));
		add("M-backspace C-backspace", (editor) => editor.#kill(editor.#wordLeft(isBreak), editor.cursor));
		add("M-d C-delete M-delete", (editor) => editor.#kill(editor.cursor, editor.#wordRight()));
		add("C-y", (editor) => editor.#yank(editor.#killed.length - 1, editor.cursor));
		add("M-y", (editor) => {
			if (editor.#step === "yank") editor.#yank(editor.#yanked.index - 1, editor.#yanked.start);
		});
		add("M-.", (editor) => editor.#yankArgument());
		add("M-u", (editor) => editor.#changeWord((letter) => letter.toUpperCase()));
		add("M-l", (editor) => editor.#changeWord((letter) => letter.toLowerCase()));
		add("M-c", (editor) => editor.#changeWord((letter, isFirst) => (isFirst ? letter.toUpperCase() : letter.toLowerCase())));
		add("C-t", (editor) => {
			const { cursor, characters } = editor;
			if (cursor === 0 || characters.length < 2) return;
			const at = Math.min(cursor, characters.length - 1);
			editor.#replace(at - 1, at + 1, [characters[at]!, characters[at - 1]!]);
		});
	}
}
