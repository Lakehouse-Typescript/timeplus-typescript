import type { Column, ColumnString } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import type { FixedStringType } from "../types/index.ts";

/** Strings that a function has returned for `fixed_string`. */
export function paddedStrings(strings: ColumnString, type: FixedStringType): Column {
	const builder = type.builder(strings.size);
	for (let row = 0; row < strings.size; row++) {
		const text = strings.get(row);
		if (text.length > type.width) throw new DbError("TOO_LARGE_STRING_SIZE", `Too large string '${text}' for fixed_string column`);
		builder.append(text);
	}
	return builder.finish();
}
