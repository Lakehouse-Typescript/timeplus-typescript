import { bytesToString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";

const OPEN = 123;
const CLOSE = 125;

const wrong = (message: string) => new DbError("BAD_ARGUMENTS", message);

/** Text between the places of a pattern, where a brace is written twice. */
const plainText = (pattern: Uint8Array, start: number, end: number) =>
	bytesToString(pattern, start, end).replace(/\{\{|\}\}/g, (pair) => pair[0]!);

function readNumber(pattern: Uint8Array, start: number, end: number, count: number): number {
	let number = 0;
	for (let i = start; i < end; i++) {
		const digit = pattern[i]! - 48;
		if (digit < 0 || digit > 9) throw wrong(`Not a number in curly braces at position ${i}`);
		number = number * 10 + digit;
		if (number >= count) throw wrong(`Too big number for arguments, must be at most ${BigInt.asUintN(64, BigInt(count - 1))}`);
	}
	return number;
}

/** Takes a pattern like `{} and {}` or `{1} and {0}` apart: byte strings stand for themselves, numbers for arguments. */
export function formatPieces(pattern: Uint8Array, count: number): (string | number)[] {
	const pieces: (string | number)[] = [];
	const addText = (start: number, end: number) => {
		if (start < end) pieces.push(plainText(pattern, start, end));
	};
	let opened = -1;
	let start = 0;
	let next = 0;
	let isNumbered: boolean | undefined;
	for (let i = 0; i < pattern.length; i++) {
		const byte = pattern[i]!;
		if (byte !== OPEN && byte !== CLOSE) continue;
		if (pattern[i + 1] === byte) {
			i++;
			continue;
		}
		if (byte === OPEN) {
			if (opened >= 0) throw wrong(`Two open curly braces without close one at position ${i}`);
			addText(start, i);
			opened = i + 1;
			continue;
		}
		if (opened < 0) throw wrong(`Closed curly brace without open one at position ${i}`);
		if (isNumbered !== undefined && isNumbered !== opened < i) {
			throw wrong("Cannot switch from automatic field numbering to manual field specification");
		}
		isNumbered = opened < i;
		if (!isNumbered && next >= count) throw wrong("Argument is too big for formatting");
		pieces.push(isNumbered ? readNumber(pattern, opened, i, count) : next++);
		opened = -1;
		start = i + 1;
	}
	if (opened >= 0) throw wrong("Last open curly brace is not closed");
	addText(start, pattern.length);
	return pieces;
}
