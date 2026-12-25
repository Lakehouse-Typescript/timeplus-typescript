import type { Column } from "../columns/index.ts";
import { NO_GROUP } from "../processors/hash-table/key-table.ts";
import { type GroupLayout, Groups, withoutCold } from "./groups.ts";

/**
 * Proton groups the rows of each input apart, and puts the groups together in a new table for each result. So it does with the pieces of
 * a window that several windows share. The order of the parts matters for functions like `latest`, and decides the order of the groups.
 */
export function joinAll(layout: GroupLayout, window: readonly Column[], parts: readonly Groups[]): Groups {
	const result = resultFor(layout, window, parts);
	for (const part of parts) {
		for (const view of part.views()) {
			result.merge(view, view.order());
			result.spill();
		}
	}
	return result;
}

/** Makes a table for all groups of some parts. If those do not fit into memory it does not either, but it does not live long. */
function resultFor(layout: GroupLayout, window: readonly Column[], parts: readonly Groups[]): Groups {
	const { cold } = layout;
	if (!cold || !parts.some((part) => part.hasCold)) return new Groups(withoutCold(layout), window);
	return new Groups({ ...layout, cold: { ...cold, lifetime: 0 } }, window);
}

/**
 * The parts with only those groups that have changed in any of them, for functions that know nothing of groups outside of memory. These
 * can be so many that they come in several turns.
 */
export function* changedTogether(layout: GroupLayout, window: readonly Column[], parts: readonly Groups[]): Generator<readonly Groups[]> {
	if (!parts.some((part) => part.hasCold)) {
		yield parts;
		return;
	}
	const changed = resultFor(layout, window, parts);
	try {
		for (const part of parts) {
			for (const view of part.views(true)) {
				changed.addKeysOf(view, view.changedInOrder());
				changed.spill();
			}
		}
		for (const view of changed.views()) yield parts.map((part) => part.alsoIn(view));
	} finally {
		changed.close();
	}
}

/** Which groups of a part have changed; those that changed first come first if `inTurn` is set. */
const changedOf = (part: Groups, inTurn: boolean): Uint32Array => (inTurn ? part.changedInTurn() : part.changedInOrder());

/** The groups that have changed in any part, with what all parts know about them. */
export function joinChanged(layout: GroupLayout, window: readonly Column[], parts: readonly Groups[], inTurn: boolean): Groups {
	const result = new Groups(withoutCold(layout), window);
	for (const part of parts) result.addKeysOf(part, changedOf(part, inTurn));
	for (const part of parts) result.mergeKnown(part);
	return result;
}

/** The groups that have changed in any part, with what all parts knew about them at the last result. */
export function joinPrevious(layout: GroupLayout, parts: readonly Groups[], inTurn: boolean): Groups {
	const result = new Groups(layout);
	for (const part of parts)
		result.addKeysOf(part, inTurn ? part.changedInTurn() : part.changedInOrder().filter((group) => part.hasOld(group)));
	for (const part of parts) result.mergeKnown(part, true);
	return result;
}

/** Like {@link joinChanged}, but the hybrid table of Proton asks each part only for the groups that changed in it. */
export function joinOwnChanges(layout: GroupLayout, parts: readonly Groups[]): Groups {
	const result = resultFor(layout, [], parts);
	for (const part of parts) {
		for (const view of part.views(true)) {
			result.merge(view, view.changedInOrder());
			result.spill();
		}
	}
	return result;
}

/**
 * Like {@link joinChanged}, but the hybrid table of Proton takes one input after the other, each with its pieces of the window: an
 * input knows nothing of the groups that change only in the inputs after it.
 */
export function joinInputs(layout: GroupLayout, window: readonly Column[], inputs: readonly (readonly Groups[])[]): Groups {
	const result = new Groups(withoutCold(layout), window);
	for (const pieces of inputs) {
		if (layout.keyTypes.length === 0 && !pieces.some((piece) => piece.hasChanges)) continue;
		for (const piece of pieces) result.addKeysOf(piece, piece.changedInOrder());
		for (const piece of pieces) result.mergeKnown(piece);
	}
	return result;
}

/**
 * What the changed groups of the hybrid table of Proton are and what they were. For each group it asks the parts in turn, and stops at
 * the first one in which the group has changed.
 */
export function joinUntilChanged(layout: GroupLayout, parts: readonly Groups[]): { before: Groups; now: Groups } {
	const own = withoutCold(layout);
	const [before, now] = [new Groups(own), new Groups(own)];
	for (const part of parts)
		before.addKeysOf(
			part,
			part.changedInOrder().filter((group) => part.hasOld(group)),
		);
	const isDone = new Uint8Array(before.size);
	for (const part of parts) {
		for (const [group, number] of part.numbersOf(before).entries()) {
			if (number === NO_GROUP || isDone[group] !== 0) continue;
			before.mergeOne(group, part, number, true);
			now.merge(part, Uint32Array.of(number));
			if (part.hasOld(number)) isDone[group] = 1;
		}
	}
	return { before, now };
}

/** The memory table of Proton does not see that pieces belong together if two `datetime` of the window are all there is as a key. */
export const keepsPiecesApart = ({ keyTypes, windowTypes }: GroupLayout): boolean =>
	keyTypes.length === 0 && windowTypes.length === 2 && windowTypes.every((type) => type.id === "datetime");

/**
 * The pieces of a window for {@link keepsPiecesApart}, with one group for each. `pieces` have the parts of all inputs. With `putsTogether`
 * the parts of a piece become one before they are taken in, which makes a difference for functions like `top_k`.
 */
export function joinPiecesApart(
	layout: GroupLayout,
	pieces: readonly { window: readonly Column[]; parts: readonly Groups[] }[],
	putsTogether: boolean,
): Groups {
	const result = new Groups({ ...layout, keyTypes: layout.windowTypes, windowTypes: [], hidesKeys: true });
	for (const { window, parts } of pieces) {
		for (const part of putsTogether ? [joinAll(layout, window, parts)] : parts) result.merge(part, part.order());
	}
	return result;
}
