import { countMarks, type MarkRange } from "./marks.ts";
import type { SelectedPart } from "./select.ts";

/** Takes marks from the front of some ranges, which are changed. */
function takeMarks(ranges: MarkRange[], count: number): MarkRange[] {
	const taken: MarkRange[] = [];
	for (let left = count; left > 0; ) {
		const { begin, end } = ranges[0]!;
		const size = Math.min(end - begin, left);
		taken.push({ begin, end: begin + size });
		left -= size;
		if (begin + size === end) ranges.shift();
		else ranges[0] = { begin: begin + size, end };
	}
	return taken;
}

/**
 * The parts in the order in which several threads read them that all have a share of about the same size: small parts come last to first.
 * With real threads the rows of one share mix with those of the others; here the shares follow each other.
 */
export function shareParts(parts: readonly SelectedPart[], threads: number, leastMarks: number): SelectedPart[] {
	const left = parts.map(({ ranges }) => [...ranges]);
	const marks = left.map(countMarks);
	const share = Math.ceil(marks.reduce((sum, one) => sum + one, 0) / threads);
	const order: SelectedPart[] = [];
	let i = parts.length - 1;
	for (let thread = 0; thread < threads && i >= 0; thread++) {
		const own: SelectedPart[] = [];
		for (let needed = share; needed > 0 && i >= 0; ) {
			const available = marks[i]!;
			// Neither the share nor what stays behind should be too small.
			if (available >= leastMarks && needed < leastMarks) needed = leastMarks;
			if (available > needed && available - needed < leastMarks) needed = available;
			const count = Math.min(needed, available);
			if (count > 0) own.push({ ...parts[i]!, ranges: count === available ? left[i]! : takeMarks(left[i]!, count) });
			marks[i]! -= count;
			needed -= count;
			if (marks[i] === 0) i--;
		}
		order.push(...own.reverse());
	}
	return order;
}
