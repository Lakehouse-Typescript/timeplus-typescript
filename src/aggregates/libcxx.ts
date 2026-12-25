/** Algorithms of C++ on arrays, where the order of equal elements shows in results or states. `less` is the order of C++. */
import { type Order, trySort, unstableSort } from "../processors/sort/unstable.ts";

export type Less<T> = (a: T, b: T) => boolean;

function siftDown<T>(list: T[], less: Less<T>, size: number, start: number): void {
	let child = start;
	if (size < 2 || (size - 2) >> 1 < child) return;
	child = 2 * child + 1;
	if (child + 1 < size && less(list[child]!, list[child + 1]!)) child++;
	if (less(list[child]!, list[start]!)) return;
	const top = list[start]!;
	let hole = start;
	do {
		list[hole] = list[child]!;
		hole = child;
		if ((size - 2) >> 1 < child) break;
		child = 2 * child + 1;
		if (child + 1 < size && less(list[child]!, list[child + 1]!)) child++;
	} while (!less(list[child]!, top));
	list[hole] = top;
}

function siftUp<T>(list: T[], less: Less<T>, size: number): void {
	if (size < 2) return;
	let last = size - 1;
	let parent = (size - 2) >> 1;
	if (!less(list[parent]!, list[last]!)) return;
	const value = list[last]!;
	do {
		list[last] = list[parent]!;
		last = parent;
		if (parent === 0) break;
		parent = (parent - 1) >> 1;
	} while (less(list[parent]!, value));
	list[last] = value;
}

/** `std::make_heap` */
export function makeHeap<T>(list: T[], less: Less<T>): void {
	for (let start = (list.length - 2) >> 1; start >= 0; start--) siftDown(list, less, list.length, start);
}

/** `std::push_heap`: takes the last element into the heap. */
export function pushHeap<T>(list: T[], less: Less<T>): void {
	siftUp(list, less, list.length);
}

/** `std::pop_heap` for the first `size` elements: moves the first one to their end. */
export function popHeap<T>(list: T[], less: Less<T>, size = list.length): void {
	if (size < 2) return;
	const top = list[0]!;
	let hole = 0;
	let child = 0;
	do {
		child = 2 * child + 1;
		if (child + 1 < size && less(list[child]!, list[child + 1]!)) child++;
		list[hole] = list[child]!;
		hole = child;
	} while (child <= (size - 2) >> 1);
	if (hole === size - 1) list[hole] = top;
	else {
		list[hole] = list[size - 1]!;
		list[size - 1] = top;
		siftUp(list, less, hole + 1);
	}
}

/** `std::sort_heap` */
export function sortHeap<T>(list: T[], less: Less<T>): void {
	for (let size = list.length; size > 1; size--) popHeap(list, less, size);
}

function reorder<T>(list: T[], sort: (order: Order, less: (a: number, b: number) => boolean) => boolean, less: Less<T>): boolean {
	const order = Uint32Array.from(list.keys());
	const source = list.slice();
	const isDone = sort(order, (a, b) => less(source[a]!, source[b]!));
	for (let i = 0; i < order.length; i++) list[i] = source[order[i]!]!;
	return isDone;
}

/** `::sort` of Proton: equal elements change places in a certain way. */
export function sortList<T>(list: T[], less: Less<T>): void {
	reorder(
		list,
		(order, compare) => {
			unstableSort(order, 0, order.length, compare);
			return true;
		},
		less,
	);
}

/** `::trySort` of Proton, which gives up with false if the list is neither short nor nearly in order. */
export function trySortList<T>(list: T[], less: Less<T>): boolean {
	return reorder(list, (order, compare) => trySort(order, 0, order.length, compare), less);
}

/** `std::sort` */
export function introsort<T>(list: T[], less: Less<T>): void {
	sortRange(list, less, 0, list.length, 2 * (31 - Math.clz32(list.length)), true);
}

const SHORT = 24;
const LONG = 128;

function swap<T>(list: T[], a: number, b: number): void {
	const value = list[a]!;
	list[a] = list[b]!;
	list[b] = value;
}

function sort3<T>(list: T[], less: Less<T>, a: number, b: number, c: number): void {
	if (!less(list[b]!, list[a]!)) {
		if (!less(list[c]!, list[b]!)) return;
		swap(list, b, c);
		if (less(list[b]!, list[a]!)) swap(list, a, b);
	} else if (less(list[c]!, list[b]!)) swap(list, a, c);
	else {
		swap(list, a, b);
		if (less(list[c]!, list[b]!)) swap(list, b, c);
	}
}

/** Sorts at most 5 elements; false if there are more. */
function sortFew<T>(list: T[], less: Less<T>, first: number, last: number): boolean {
	const count = last - first;
	if (count > 5) return false;
	if (count === 2 && less(list[first + 1]!, list[first]!)) swap(list, first, first + 1);
	if (count < 3) return true;
	sort3(list, less, first, first + 1, first + 2);
	for (let added = first + 3; added < last; added++) {
		for (let at = added; at > first && less(list[at]!, list[at - 1]!); at--) swap(list, at, at - 1);
	}
	return true;
}

/** Sorts by insertion, but gives up with false after some elements that were out of place. */
function insertUpTo<T>(list: T[], less: Less<T>, first: number, last: number, limit: number): boolean {
	let moved = 0;
	for (let i = first + 1; i < last; i++) {
		const value = list[i]!;
		let at = i;
		for (; at > first && less(value, list[at - 1]!); at--) list[at] = list[at - 1]!;
		if (at === i) continue;
		list[at] = value;
		if (++moved === limit) return i + 1 === last;
	}
	return true;
}

function sortIfNearlySorted<T>(list: T[], less: Less<T>, first: number, last: number): boolean {
	if (sortFew(list, less, first, last)) return true;
	sort3(list, less, first, first + 1, first + 2);
	return insertUpTo(list, less, first, last, 8);
}

function choosePivot<T>(list: T[], less: Less<T>, first: number, last: number): void {
	const half = first + ((last - first) >> 1);
	if (last - first <= LONG) {
		sort3(list, less, half, first, last - 1);
		return;
	}
	sort3(list, less, first, half, last - 1);
	sort3(list, less, first + 1, half - 1, last - 2);
	sort3(list, less, first + 2, half + 1, last - 3);
	sort3(list, less, half - 1, half, half + 1);
	swap(list, first, half);
}

/** Puts what is less than the first element before it and all else behind it. Gives its new place, negated and less one if there was nothing to do. */
function splitBelow<T>(list: T[], less: Less<T>, first: number, last: number): number {
	const pivot = list[first]!;
	let left = first + 1;
	let right = last;
	while (less(list[left]!, pivot)) left++;
	if (left === first + 1) {
		while (left < right && !less(list[--right]!, pivot)) {}
	} else while (!less(list[--right]!, pivot)) {}
	const wasSplit = left >= right;
	while (left < right) {
		swap(list, left, right);
		while (less(list[++left]!, pivot)) {}
		while (!less(list[--right]!, pivot)) {}
	}
	list[first] = list[left - 1]!;
	list[left - 1] = pivot;
	return wasSplit ? -left : left - 1;
}

/** Puts what is equal to the first element before all that is greater. Gives the place of the first greater one. */
function splitEqual<T>(list: T[], less: Less<T>, first: number, last: number): number {
	const pivot = list[first]!;
	let left = first + 1;
	let right = last;
	while (left < right && !less(pivot, list[left]!)) left++;
	if (left < right) while (less(pivot, list[--right]!)) {}
	while (left < right) {
		swap(list, left, right);
		while (!less(pivot, list[++left]!)) {}
		while (less(pivot, list[--right]!)) {}
	}
	list[first] = list[left - 1]!;
	list[left - 1] = pivot;
	return left;
}

function sortRange<T>(list: T[], less: Less<T>, start: number, end: number, levels: number, isLeftmost: boolean): void {
	let first = start;
	let last = end;
	for (let depth = levels, leftmost = isLeftmost; ; ) {
		if (sortFew(list, less, first, last)) return;
		if (last - first < SHORT) {
			insertUpTo(list, less, first, last, Number.POSITIVE_INFINITY);
			return;
		}
		if (depth === 0) {
			const part = list.slice(first, last);
			makeHeap(part, less);
			sortHeap(part, less);
			for (let i = 0; i < part.length; i++) list[first + i] = part[i]!;
			return;
		}
		depth--;
		choosePivot(list, less, first, last);
		if (!leftmost && !less(list[first - 1]!, list[first]!)) {
			first = splitEqual(list, less, first, last);
			continue;
		}
		const split = splitBelow(list, less, first, last);
		const pivot = split < 0 ? -split - 1 : split;
		if (split < 0) {
			const isLeftSorted = sortIfNearlySorted(list, less, first, pivot);
			if (sortIfNearlySorted(list, less, pivot + 1, last)) {
				if (isLeftSorted) return;
				last = pivot;
				continue;
			}
			if (isLeftSorted) {
				first = pivot + 1;
				continue;
			}
		}
		sortRange(list, less, first, pivot, depth, leftmost);
		leftmost = false;
		first = pivot + 1;
	}
}
