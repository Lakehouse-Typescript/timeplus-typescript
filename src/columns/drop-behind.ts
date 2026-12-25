import type { ColumnBuilder } from "./column.ts";
import { ArrayBuilder, MapBuilder, TupleBuilder } from "./nested.ts";

/** Takes back what stands behind the first `size` rows, also where a row has not all of its parts yet. */
export function dropBehind(builder: ColumnBuilder, size: number): void {
	if (builder instanceof TupleBuilder) {
		for (const element of builder.elements) dropBehind(element, size);
		builder.size = Math.min(builder.size, size);
	} else if (builder instanceof MapBuilder) dropBehind(builder.nested, size);
	else if (builder instanceof ArrayBuilder) {
		if (builder.size >= size) dropBehind(builder.data, builder.elementsBefore(size));
		if (builder.size > size) builder.pop(builder.size - size);
	} else if (builder.size > size) builder.pop(builder.size - size);
}
