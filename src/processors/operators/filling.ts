import { DbError } from "../../common/errors.ts";
import { type Next, Operator } from "../operator.ts";
import type { Header } from "../../common/block.ts";
import type { SortDescription } from "../descriptions.ts";
import type { InterpolateDescription } from "../steps/sorting.ts";

export class FillingTransform extends Operator {
	readonly name = "FillingTransform";

	constructor(
		input: Operator,
		header: Header,
		_order: SortDescription,
		_fill: SortDescription,
		_interpolate: InterpolateDescription | undefined,
		_bySortingPrefix: boolean,
	) {
		super(header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}
