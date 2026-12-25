/**
 * The sort algorithms of Proton that do not keep the order of equal elements: pattern-defeating quicksort and selection by Floyd and
 * Rivest. Rows with equal keys leave a query in the order in which these algorithms put them, so each swap has to be the same.
 */

/** Tells if the row `a` has to come before the row `b`. */
export type Less = (a: number, b: number) => boolean;
export type Order = Uint32Array;

const INSERTION_SORT = 24;
const NINTHER = 128;
const MOVES_BEFORE_GIVING_UP = 8;

function swap(order: Order, a: number, b: number): void {
	const row = order[a]!;
	order[a] = order[b]!;
	order[b] = row;
}

function insertionSort(order: Order, begin: number, end: number, less: Less): void {
	for (let current = begin + 1; current < end; current++) {
		const row = order[current]!;
		let to = current;
		while (to > begin && less(row, order[to - 1]!)) {
			order[to] = order[to - 1]!;
			to--;
		}
		order[to] = row;
	}
}

/** Gives up with false when too many elements had to move. */
function shortInsertionSort(order: Order, begin: number, end: number, less: Less): boolean {
	let moves = 0;
	for (let current = begin + 1; current < end; current++) {
		const row = order[current]!;
		let to = current;
		while (to > begin && less(row, order[to - 1]!)) {
			order[to] = order[to - 1]!;
			to--;
		}
		order[to] = row;
		moves += current - to;
		if (moves > MOVES_BEFORE_GIVING_UP) return false;
	}
	return true;
}

function sort2(order: Order, a: number, b: number, less: Less): void {
	if (less(order[b]!, order[a]!)) swap(order, a, b);
}

function sort3(order: Order, a: number, b: number, c: number, less: Less): void {
	sort2(order, a, b, less);
	sort2(order, b, c, less);
	sort2(order, a, b, less);
}

/** Puts the median of three elements, or of nine in a longer range, at the beginning. */
function choosePivot(order: Order, begin: number, end: number, less: Less): void {
	const half = (end - begin) >> 1;
	if (end - begin > NINTHER) {
		sort3(order, begin, begin + half, end - 1, less);
		sort3(order, begin + 1, begin + (half - 1), end - 2, less);
		sort3(order, begin + 2, begin + (half + 1), end - 3, less);
		sort3(order, begin + (half - 1), begin + half, begin + (half + 1), less);
		swap(order, begin, begin + half);
	} else sort3(order, begin + half, begin, end - 1, less);
}

let wasPartitioned = false;

/** Elements equal to the first one go to its right. Returns where the first one is then, and sets {@link wasPartitioned}. */
function partitionRight(order: Order, begin: number, end: number, less: Less): number {
	const pivot = order[begin]!;
	let first = begin;
	let last = end;
	while (less(order[++first]!, pivot));
	if (first - 1 === begin) while (first < last && !less(order[--last]!, pivot));
	else while (!less(order[--last]!, pivot));
	wasPartitioned = first >= last;
	while (first < last) {
		swap(order, first, last);
		while (less(order[++first]!, pivot));
		while (!less(order[--last]!, pivot));
	}
	order[begin] = order[first - 1]!;
	order[first - 1] = pivot;
	return first - 1;
}

/** Elements equal to the first one go to its left. */
function partitionLeft(order: Order, begin: number, end: number, less: Less): number {
	const pivot = order[begin]!;
	let first = begin;
	let last = end;
	while (less(pivot, order[--last]!));
	if (last + 1 === end) while (first < last && !less(pivot, order[++first]!));
	else while (!less(pivot, order[++first]!));
	while (first < last) {
		swap(order, first, last);
		while (less(pivot, order[--last]!));
		while (!less(pivot, order[++first]!));
	}
	order[begin] = order[last]!;
	order[last] = pivot;
	return last;
}

/** Moves some elements around after a bad choice of the pivot. */
function breakPatterns(order: Order, begin: number, pivot: number, end: number): void {
	const left = pivot - begin;
	const right = end - pivot - 1;
	if (left >= INSERTION_SORT) {
		const quarter = left >> 2;
		swap(order, begin, begin + quarter);
		swap(order, pivot - 1, pivot - quarter);
		if (left > NINTHER) {
			swap(order, begin + 1, begin + quarter + 1);
			swap(order, begin + 2, begin + quarter + 2);
			swap(order, pivot - 2, pivot - (quarter + 1));
			swap(order, pivot - 3, pivot - (quarter + 2));
		}
	}
	if (right >= INSERTION_SORT) {
		const quarter = right >> 2;
		swap(order, pivot + 1, pivot + 1 + quarter);
		swap(order, end - 1, end - quarter);
		if (right > NINTHER) {
			swap(order, pivot + 2, pivot + 2 + quarter);
			swap(order, pivot + 3, pivot + 3 + quarter);
			swap(order, end - 2, end - (1 + quarter));
			swap(order, end - 3, end - (2 + quarter));
		}
	}
}

function siftDown(order: Order, begin: number, size: number, from: number, less: Less): void {
	const row = order[begin + from]!;
	let hole = from;
	for (;;) {
		let child = 2 * hole + 1;
		if (child >= size) break;
		if (child + 1 < size && less(order[begin + child]!, order[begin + child + 1]!)) child++;
		if (less(order[begin + child]!, row)) break;
		order[begin + hole] = order[begin + child]!;
		hole = child;
	}
	order[begin + hole] = row;
}

function heapSort(order: Order, begin: number, end: number, less: Less): void {
	const size = end - begin;
	for (let i = (size >> 1) - 1; i >= 0; i--) siftDown(order, begin, size, i, less);
	for (let last = size - 1; last > 0; last--) {
		swap(order, begin, begin + last);
		siftDown(order, begin, last, 0, less);
	}
}

const log2 = (value: number): number => 31 - Math.clz32(value);

function sortLoop(order: Order, begin: number, end: number, less: Less, badAllowed: number, leftmost: boolean): void {
	for (;;) {
		const size = end - begin;
		if (size < INSERTION_SORT) {
			insertionSort(order, begin, end, less);
			return;
		}
		choosePivot(order, begin, end, less);
		if (!leftmost && !less(order[begin - 1]!, order[begin]!)) {
			begin = partitionLeft(order, begin, end, less) + 1;
			continue;
		}
		const pivot = partitionRight(order, begin, end, less);
		const partitioned = wasPartitioned;
		const eighth = size >> 3;
		if (pivot - begin < eighth || end - pivot - 1 < eighth) {
			if (--badAllowed === 0) {
				heapSort(order, begin, end, less);
				return;
			}
			breakPatterns(order, begin, pivot, end);
		} else if (partitioned && shortInsertionSort(order, begin, pivot, less) && shortInsertionSort(order, pivot + 1, end, less)) {
			return;
		}
		sortLoop(order, begin, pivot, less, badAllowed, leftmost);
		begin = pivot + 1;
		leftmost = false;
	}
}

/** Sorts the places `[begin, end)` of `order`. */
export function unstableSort(order: Order, begin: number, end: number, less: Less): void {
	if (begin < end) sortLoop(order, begin, end, less, log2(end - begin), true);
}

function trySortLoop(
	order: Order,
	begin: number,
	end: number,
	less: Less,
	badAllowed: number,
	tries: number,
	force: boolean,
	leftmost: boolean,
): boolean {
	for (;;) {
		if (!force && tries === 0) return false;
		const size = end - begin;
		if (size < INSERTION_SORT) {
			insertionSort(order, begin, end, less);
			return true;
		}
		choosePivot(order, begin, end, less);
		if (!leftmost && !less(order[begin - 1]!, order[begin]!)) {
			begin = partitionLeft(order, begin, end, less) + 1;
			continue;
		}
		const pivot = partitionRight(order, begin, end, less);
		const partitioned = wasPartitioned;
		const eighth = size >> 3;
		if (pivot - begin < eighth || end - pivot - 1 < eighth) {
			if (!force) return false;
			if (--badAllowed === 0) {
				heapSort(order, begin, end, less);
				return true;
			}
			breakPatterns(order, begin, pivot, end);
		} else if (partitioned && shortInsertionSort(order, begin, pivot, less) && shortInsertionSort(order, pivot + 1, end, less)) {
			return true;
		}
		if (!trySortLoop(order, begin, pivot, less, badAllowed, tries - 1, force, leftmost)) return false;
		force = true;
		tries--;
		begin = pivot + 1;
		leftmost = false;
	}
}

/**
 * Sorts a range that is in order already, or nearly, or in the opposite order. Returns false if it is not of that kind; some elements
 * may have changed places then.
 */
export function trySort(order: Order, begin: number, end: number, less: Less): boolean {
	const size = end - begin;
	if (size === 0) return true;
	if (size > 160) {
		const step = Math.floor(size / 16);
		let odd = 0;
		for (let i = 1; i < 16; i++) {
			const previous = order[begin + step * (i - 1)]!;
			const current = order[begin + step * i]!;
			const next = order[begin + step * (i + 1) - 1]!;
			if (less(previous, current) !== less(current, next) && ++odd > 3) return false;
		}
	}
	return trySortLoop(order, begin, end, less, log2(size), 3, false, true);
}

/** Moves the element that belongs to place `k` there, smaller ones to its left and greater ones to its right. */
function selectPlace(order: Order, base: number, left: number, right: number, k: number, less: Less): void {
	while (right > left) {
		if (right - left > 600) {
			const n = right - left + 1;
			const i = k - left + 1;
			const z = Math.log(n);
			const s = 0.5 * Math.exp((2 * z) / 3);
			let sd = 0.5 * Math.sqrt((z * s * (n - s)) / n);
			if (i < n / 2) sd *= -1;
			const newLeft = Math.max(left, Math.trunc(k - (i * s) / n + sd));
			const newRight = Math.min(right, Math.trunc(k + ((n - i) * s) / n + sd));
			selectPlace(order, base, newLeft, newRight, k, less);
		}
		let i = left;
		let j = right;
		swap(order, base + left, base + k);
		const swapped = less(order[base + left]!, order[base + right]!);
		if (swapped) swap(order, base + left, base + right);
		const place = base + (swapped ? left : right);
		while (i < j) {
			swap(order, base + i, base + j);
			i++;
			j--;
			while (less(order[base + i]!, order[place]!)) i++;
			while (less(order[place]!, order[base + j]!)) j--;
		}
		if (swapped) swap(order, base + left, base + j);
		else {
			j++;
			swap(order, base + right, base + j);
		}
		if (j <= k) left = j + 1;
		if (k <= j) right = j - 1;
	}
}

/** Like {@link shortInsertionSort}, as the standard library of Proton has it: it counts the elements that move, not their steps. */
function libraryShortSort(order: Order, begin: number, end: number, less: Less): boolean {
	const few = Math.min(end, begin + (end - begin <= 5 ? 5 : 3));
	insertionSort(order, begin, few, less);
	let moved = 0;
	for (let current = few; current < end; current++) {
		const row = order[current]!;
		if (!less(row, order[current - 1]!)) continue;
		let to = current;
		do {
			order[to] = order[to - 1]!;
			to--;
		} while (to > begin && less(row, order[to - 1]!));
		order[to] = row;
		if (++moved === MOVES_BEFORE_GIVING_UP) return current + 1 === end;
	}
	return true;
}

/** Like the loop of {@link unstableSort}, as the standard library of Proton has it. */
function librarySortLoop(order: Order, begin: number, end: number, less: Less, depth: number, leftmost: boolean): void {
	for (;;) {
		if (end - begin < INSERTION_SORT) {
			insertionSort(order, begin, end, less);
			return;
		}
		if (depth-- === 0) {
			heapSort(order, begin, end, less);
			return;
		}
		choosePivot(order, begin, end, less);
		if (!leftmost && !less(order[begin - 1]!, order[begin]!)) {
			begin = partitionLeft(order, begin, end, less) + 1;
			continue;
		}
		const pivot = partitionRight(order, begin, end, less);
		if (wasPartitioned) {
			const left = libraryShortSort(order, begin, pivot, less);
			if (libraryShortSort(order, pivot + 1, end, less)) {
				if (left) return;
				end = pivot;
				continue;
			}
			if (left) {
				begin = pivot + 1;
				continue;
			}
		}
		librarySortLoop(order, begin, pivot, less, depth, leftmost);
		begin = pivot + 1;
		leftmost = false;
	}
}

/** Puts the smallest elements of `[begin, end)` into the places before `middle`, sorted. The others are in any order. */
export function partialSort(order: Order, begin: number, middle: number, end: number, less: Less): void {
	if (begin === end || begin === middle) return;
	selectPlace(order, begin, 0, end - begin - 1, middle - begin - 1, less);
	librarySortLoop(order, begin, middle, less, 2 * log2(middle - begin), true);
}
