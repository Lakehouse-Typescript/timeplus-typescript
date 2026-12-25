import type { SortColumn, SortDescription } from "./descriptions.ts";
import { JsonMap } from "./json-text.ts";

/** `a ASC, b DESC WITH FILL` */
export function sortDescriptionText(order: SortDescription): string {
	return order.map(({ name, direction, fill }) => `${name} ${direction > 0 ? "ASC" : "DESC"}${fill ? " WITH FILL" : ""}`).join(", ");
}

export function sortDescriptionJson(order: SortDescription): JsonMap[] {
	return order.map(({ name, direction, fill }) =>
		new JsonMap()
			.add("Column", name)
			.add("Ascending", direction > 0)
			.add("With Fill", fill !== undefined),
	);
}

export function sameSortColumn(a: SortColumn, b: SortColumn): boolean {
	return (
		a.name === b.name && a.direction === b.direction && a.nullsDirection === b.nullsDirection && a.collator?.locale === b.collator?.locale
	);
}

/** True if rows that are sorted by `order` are also sorted by `prefix`. */
export function hasSortPrefix(order: SortDescription, prefix: SortDescription): boolean {
	return prefix.length <= order.length && prefix.every((column, i) => sameSortColumn(column, order[i]!));
}

export function commonSortPrefix(a: SortDescription, b: SortDescription): SortDescription {
	let length = 0;
	while (length < a.length && length < b.length && sameSortColumn(a[length]!, b[length]!)) length++;
	return a.slice(0, length);
}
