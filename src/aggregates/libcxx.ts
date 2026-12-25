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
