import { DbError } from "../common/errors.ts";

/** Patterns such as `day{01..31}*.csv` or `{a,b}/?.tsv`, as in the shell. */

const rangeGlob = /\{(\d+\.\.\d+)\}/;
/** The parts must not have braces, stars or commas in them. One letter alone does not match. */
const listGlob = /\{([^{}*,]+[^{}*]*[^{}*,])\}/;

function numbersOf(range: string): string[] {
	const [first, last] = range.split("..") as [string, string];
	let [low, high] = [first, last];
	if (Number(low) > Number(high)) [low, high] = [high, low];
	const hasZeros = low.startsWith("0");
	const width = low.length === 1 && hasZeros ? 1 : Math.max(low.length, high.length);
	const numbers: string[] = [];
	for (let i = Number(low); i <= Number(high); i++) numbers.push(hasZeros ? String(i).padStart(width, "0") : String(i));
	return numbers;
}

/** The regular expression for a name of a file or folder. */
export function globToRegExp(glob: string): RegExp {
	let rest = glob.replace(/[[\]|+\-()\\]/g, "\\$&");
	let result = "";
	for (;;) {
		const range = rangeGlob.exec(rest);
		const list = listGlob.exec(rest);
		const isRange = range !== null && (!list || range.index <= list.index);
		const found = isRange ? range : list;
		if (!found) break;
		const choices = isRange ? numbersOf(found[1]!).join("|") : found[1]!.replaceAll(",", "|");
		result += `${rest.slice(0, found.index)}(${choices})`;
		rest = rest.slice(found.index + found[0].length);
	}
	result += rest;
	let pattern = "";
	let previous = " ";
	for (const letter of result) {
		if (previous === "*" && letter === "*") pattern += "[^{}]";
		else if (letter === "?" || letter === "*") {
			pattern += "[^/]";
			if (letter === "?") continue;
		} else if (letter === "." || letter === "{" || letter === "}") pattern += "\\";
		pattern += letter;
		previous = letter;
	}
	try {
		return new RegExp(`^(?:${pattern})$`, "s");
	} catch (error) {
		throw new DbError("CANNOT_COMPILE_REGEXP", `Cannot compile regex from glob (${glob}): ${(error as Error).message}`);
	}
}

/** Takes `{a,b}` apart: gives a pattern for each choice. Ranges of numbers stay. */
export function expandChoices(path: string): string[] {
	const [left, right] = [path.indexOf("{"), path.indexOf("}")];
	const isOneLetter = left >= 0 && right - left === 2;
	const hasList = listGlob.test(path) && !rangeGlob.test(path);
	if (!hasList && !isOneLetter) return [path];

	const fail = (letter: string, at: number): never => {
		throw new DbError("BAD_ARGUMENTS", `Unexpected '${letter}' found in path '${path}' at position ${at}.`);
	};
	const places: number[] = [];
	let isClosed = false;
	for (let i = 0; i < path.length && !isClosed; i++) {
		const letter = path[i]!;
		if (letter === "{" ? places.length > 0 : (letter === "}" || letter === ",") && places.length === 0) fail(letter, i);
		if (letter === "{" || letter === "}" || letter === ",") places.push(i);
		isClosed = letter === "}";
	}
	if (!isClosed) throw new DbError("BAD_ARGUMENTS", `Invalid {} glob in path ${path}.`);
	const [start, end] = [path.slice(0, places[0]), path.slice(places.at(-1)! + 1)];
	return places.slice(1).flatMap((place, i) => expandChoices(start + path.slice(places[i]! + 1, place) + end));
}

/**
 * Takes apart a description of several addresses: `,` stands between servers and `|` between copies of the same, also in braces, where
 * there may be a range of numbers too. What is in braces around the other separator stays as it is.
 */
export function expandAddresses(text: string, separator: "," | "|", most: number): string[] {
	if (text === "") return [""];
	const invalid = (problem: string): DbError => new DbError("BAD_ARGUMENTS", `Function 'remote': ${problem}`);
	const tooMany = (): DbError => invalid("first argument generates too many result addresses");
	const found: string[] = [];
	let current: string[] = [];
	const append = (pieces: string[]): void => {
		if (pieces.length === 0) return;
		if (pieces.length * current.length > most) throw tooMany();
		current = current.length === 0 ? pieces : current.flatMap((start) => pieces.map((piece) => start + piece));
	};
	for (let i = 0; i < text.length; i++) {
		if (text[i] === separator) {
			found.push(...current);
			current = [];
		} else if (text[i] === "{") {
			const end = closingBrace(text, i);
			if (end < 0) throw invalid("incorrect brace sequence in first argument");
			const inner = text.slice(i + 1, end);
			const dots = inner.lastIndexOf("..");
			if (dots >= 0) append(addressRange(inner, dots, most, invalid, tooMany));
			else append(inner.includes(separator) ? expandAddresses(inner, separator, most) : [`{${inner}}`]);
			i = end;
		} else {
			let end = i + 1;
			while (end < text.length && text[end] !== separator && text[end] !== "{") end++;
			append([text.slice(i, end)]);
			i = end - 1;
		}
	}
	found.push(...current);
	if (found.length > most) throw tooMany();
	return found;
}

function closingBrace(text: string, start: number): number {
	let depth = 0;
	for (let i = start; i < text.length; i++) {
		if (text[i] === "{") depth++;
		else if (text[i] === "}" && --depth === 0) return i;
	}
	return -1;
}

function addressRange(range: string, dots: number, most: number, invalid: (problem: string) => DbError, tooMany: () => DbError): string[] {
	const [first, last] = [range.slice(0, dots), range.slice(dots + 2)];
	const isNumber = (digits: string): boolean => /^\d*$/.test(digits) && Number(digits) <= 1e15;
	const wrong = (problem: string): DbError => invalid(`incorrect argument in braces (${problem}): {${range}}`);
	if (!isNumber(first)) throw wrong("Incorrect left number");
	if (!isNumber(last)) throw wrong("Incorrect right number");
	const [low, high] = [Number(first), Number(last)];
	if (low > high) throw wrong("left number is greater then right");
	if (high - low + 1 > most) throw tooMany();
	// Numbers of the same length keep it.
	const width = first.length === last.length ? first.length : 0;
	return Array.from({ length: high - low + 1 }, (_, i) => String(low + i).padStart(width, "0"));
}
