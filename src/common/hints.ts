function distance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let j = 1; j <= a.length; j++) {
		row[0] = j;
		let before = j - 1;
		for (let i = 1; i <= b.length; i++) {
			const old = row[i]!;
			row[i] = Math.min(before + (a[j - 1] === b[i - 1] ? 0 : 1), row[i - 1]! + 1, old + 1);
			before = old;
		}
	}
	return row[b.length]!;
}

/** Names that somebody who wrote `name` may have meant, the most likely first. */
export function findHints(name: string, known: Iterable<string>, most = 2, mostMistakes = Number.POSITIVE_INFINITY): string[] {
	const mistakes = Math.min(Math.floor((name.length + 2) / 3), mostMistakes);
	const lower = name.toLowerCase();
	const found: { name: string; distance: number }[] = [];
	for (const other of known) {
		const least = Math.abs(name.length - other.length);
		if (least > mistakes || (least > 0 && Math.floor(name.length / least) < 3)) continue;
		const far = distance(other.toLowerCase(), lower);
		if (far <= mistakes) found.push({ name: other, distance: far });
	}
	return found
		.sort((a, b) => a.distance - b.distance)
		.slice(0, most)
		.map((hint) => hint.name);
}

/** `['a','b']` */
export function formatNames(names: Iterable<string>): string {
	return `[${Array.from(names, (name) => `'${name.replace(/[\\']/g, "\\$&")}'`).join(",")}]`;
}

/** `. Maybe you meant: ['a']`, or nothing without hints. */
export function hintsSuffix(hints: readonly string[]): string {
	return hints.length > 0 ? `. Maybe you meant: ${formatNames(hints)}` : "";
}
