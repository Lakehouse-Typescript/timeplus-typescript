import { DbError } from "../../common/errors.ts";
import { type Next, Operator } from "../operator.ts";
import type { Header } from "../../common/block.ts";
import type { TotalsHavingOptions } from "../steps/aggregating.ts";

/** `totals_mode` */
export type TotalsMode = "before_having" | "after_having_inclusive" | "after_having_exclusive" | "after_having_auto";

export class TotalsHavingTransform extends Operator {
	readonly name = "TotalsHavingTransform";

	constructor(input: Operator, header: Header, _options: TotalsHavingOptions) {
		super(header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}
