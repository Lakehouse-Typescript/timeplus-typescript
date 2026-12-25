import { characterWidth } from "../formats/utf8.ts";

/** Draws the text that is being written in a terminal, always at the same place as long as it is written. */

export interface Output {
	write(text: string): unknown;
	readonly columns?: number;
	readonly rows?: number;
}

const CLEAR_LINE = "\x1b[K";
const CLEAR_BELOW = "\x1b[J";

/** How a character is shown: tabs as spaces, others that have no picture as ^A. */
function shown(character: string): string {
	if (character === "\t") return "    ";
	const code = character.codePointAt(0)!;
	return code < 32 || code === 127 ? `^${String.fromCharCode(code ^ 64)}` : character;
}

export function widthOf(text: string): number {
	let width = 0;
	for (const character of text) width += characterWidth(character.codePointAt(0)!);
	return width;
}

interface Row {
	text: string;
	width: number;
}

export class Screen {
	readonly #output: Output;
	/** Between the first row and the one with the cursor. */
	#cursorRow = 0;

	constructor(output: Output) {
		this.#output = output;
	}

	get columns(): number {
		return this.#output.columns || 80;
	}

	get #height(): number {
		return this.#output.rows || 24;
	}

	write(text: string): void {
		this.#output.write(text);
	}

	/** The next text is drawn from here on. */
	start(): void {
		this.#cursorRow = 0;
	}

	/** Shows a prompt and the text behind it. Lines after the first are moved to the right as far as the prompt goes. */
	draw(prompt: string, characters: readonly string[], cursor: number, styles: readonly string[] | undefined): void {
		const { columns } = this;
		const indent = widthOf(prompt);
		const rows: Row[] = [{ text: prompt, width: indent }];
		let style = "";
		const setStyle = (next: string): void => {
			if (next === style) return;
			rows.at(-1)!.text += next === "" ? "\x1b[0m" : `\x1b[0;${next}m`;
			style = next;
		};
		const place = { row: 0, column: indent };
		for (let i = 0; i <= characters.length; i++) {
			let row = rows.at(-1)!;
			const character = characters[i];
			const text = character === undefined || character === "\n" ? "" : shown(character);
			const width = widthOf(text);
			if (row.width + Math.max(width, 1) > columns && (character !== "\n" || i === cursor)) rows.push((row = { text: "", width: 0 }));
			if (i === cursor) Object.assign(place, { row: rows.length - 1, column: row.width });
			if (character === undefined) break;
			if (character === "\n") {
				setStyle("");
				rows.push({ text: " ".repeat(indent), width: indent });
				continue;
			}
			setStyle(styles?.[i] ?? "");
			row.text += text;
			row.width += width;
		}
		setStyle("");
		// Of a text that is higher than the terminal only the rows around the cursor are there.
		const height = this.#height;
		const first = Math.min(Math.max(0, place.row - height + 1), Math.max(0, rows.length - height));
		const visible = rows.slice(first, first + height);
		let drawn = this.#toStart();
		for (const [i, { text, width }] of visible.entries()) {
			// Behind the last cell of a row there is nothing to clear, and the next character goes on in the next one.
			const end = width >= columns ? "" : CLEAR_LINE;
			drawn += `${i === 0 ? "" : "\r\n"}${text}${end}`;
		}
		drawn += CLEAR_BELOW;
		const up = visible.length - 1 - (place.row - first);
		drawn += `${up > 0 ? `\x1b[${up}A` : ""}\r${place.column > 0 ? `\x1b[${place.column}C` : ""}`;
		this.#cursorRow = place.row - first;
		this.write(drawn);
	}

	#toStart(): string {
		return `${this.#cursorRow > 0 ? `\x1b[${this.#cursorRow}A` : ""}\r`;
	}

	clear(): void {
		this.#cursorRow = 0;
		this.write("\x1b[H\x1b[2J");
	}
}
