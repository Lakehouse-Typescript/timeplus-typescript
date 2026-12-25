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
