/**
 * Finds a text that must be part of every match of a regular expression, so that most texts can be ruled out by a plain search. This reads the
 * expression in the same rough way as Proton does, because what it gets wrong shows in the results: for instance an expression that ends with a zero
 * byte or with a bracket too many is taken for what stands in front of that.
 */
export interface Required {
	/** The text that must be there; may be empty. */
	readonly text: string;
	/** The expression is nothing but this text. */
	readonly isAll: boolean;
	/** Each match begins with the text. */
	readonly isPrefix: boolean;
}

interface Part {
	text: string;
	isPrefix: boolean;
}

interface Result extends Required {
	readonly isSuffix: boolean;
	/** Where the expression goes on. */
	readonly end: number;
}

/** These are in nearly every address, so searching for them is of no use. */
const common = new Set(["://", "http://", "www", "Windows "]);
const escapable = "|()^$.[]?*+-{}/";
const flagLetters = "-imsUu";
const SHORTEST = 3;

/** The end of a name like `<name>` that begins at `start`, or `otherwise` if it is none. */
function skipName(pattern: string, start: number, otherwise: number): number {
	const closing = pattern[start] === "<" ? ">" : "'";
	for (let at = start + 1; at < pattern.length; at++) {
		if (pattern[at] === closing) return at;
		if (!/[0-9a-zA-Z]/.test(pattern[at]!)) return otherwise;
	}
	return otherwise;
}

function analyze(pattern: string, start: number): Result {
	let at = start;
	let isAll = true;
	let isPrefix = true;
	let isCaseless = false;
	let hasBranches = false;
	let squares = 0;
	let inCounts = false;
	const parts: Part[] = [{ text: "", isPrefix: false }];

	const breakText = () => {
		isAll = false;
		isPrefix = false;
		if (squares === 0 && parts.at(-1)!.text !== "") parts.push({ text: "", isPrefix: false });
	};
	const addPlain = (char: string) => {
		if (squares > 0 || inCounts) return;
		const last = parts.at(-1)!;
		if (last.text === "") last.isPrefix = isPrefix;
		last.text += char;
	};
	const nothing: Result = { text: "", isAll: false, isPrefix: false, isSuffix: false, end: pattern.length };

	loop: while (at < pattern.length) {
		const char = pattern[at]!;
		switch (char) {
			case "\0":
				at = pattern.length;
				break loop;
			case "\\":
				if (++at === pattern.length) break loop;
				if (escapable.includes(pattern[at]!)) addPlain(pattern[at]!);
				else breakText();
				break;
			case "|":
				isAll = false;
				isPrefix = false;
				if (squares === 0) {
					hasBranches = true;
					at++;
					break loop;
				}
				break;
			case "(": {
				isAll = false;
				if (squares > 0) break;
				let inside = at;
				const next = pattern[at + 1] === "?" ? pattern[at + 2] : undefined;
				if (next !== undefined && flagLetters.includes(next)) {
					inside += 2;
					for (; inside < pattern.length && flagLetters.includes(pattern[inside]!); inside++) isCaseless ||= pattern[inside] === "i";
					if (inside === pattern.length) return nothing;
					if (pattern[inside] === ")") {
						at = inside;
						break;
					}
				} else if (next === ":") inside += 2;
				else if (at + 3 < pattern.length && (next === "<" || next === "'")) inside = skipName(pattern, at + 2, at);
				else if (next === "P" && pattern[at + 3] === "<") inside = skipName(pattern, at + 3, at);
				const group = analyze(pattern, inside + 1);
				at = group.end;
				if (at === pattern.length) return nothing;
				const after = pattern[at + 1];
				if (after === "?" || after === "*" || (after === "{" && pattern[at + 2] === "0")) {
					breakText();
					break;
				}
				const wasPrefix: boolean = isPrefix;
				if (group.isPrefix) {
					const last = parts.at(-1)!;
					last.text += group.text;
					last.isPrefix = isPrefix;
				} else {
					breakText();
					const last = parts.at(-1)!;
					last.text = group.text;
					last.isPrefix = false;
				}
				isPrefix = wasPrefix && group.isPrefix && group.isSuffix;
				if (parts.at(-1)!.text !== "" && !group.isSuffix) parts.push({ text: "", isPrefix: false });
				break;
			}
			case "[":
				squares++;
				breakText();
				break;
			case "]":
				if (squares === 0) addPlain(char);
				else {
					squares--;
					breakText();
				}
				break;
			case ")":
				if (squares === 0) break loop;
				break;
			case "^":
			case "$":
			case ".":
			case "+":
				breakText();
				break;
			case "{":
			case "?":
			case "*": {
				if (char === "{") inCounts = true;
				const last = parts.at(-1)!;
				// What stands in front may be missing.
				if (squares === 0) last.text = last.text.slice(0, -1);
				breakText();
				break;
			}
			case "}":
				if (inCounts) inCounts = false;
				else addPlain(char);
				break;
			default:
				addPlain(char);
		}
		at++;
	}

	if (hasBranches) return { ...nothing, end: analyze(pattern, at).end };
	if (isAll) return { text: parts[0]!.text, isAll, isPrefix: true, isSuffix: true, end: at };
	let best = parts[0]!;
	let length = 0;
	if (!isCaseless) {
		for (const part of parts) {
			if (part.text.length <= length || common.has(part.text)) continue;
			best = part;
			length = part.text.length;
		}
	}
	if (length < SHORTEST && (start === 0 || length === 0)) return { ...nothing, end: at };
	return { text: best.text, isAll, isPrefix: best.isPrefix, isSuffix: best === parts.at(-1), end: at };
}

/** `pattern` is a byte string. */
export function findRequired(pattern: string): Required {
	return analyze(pattern, 0);
}
