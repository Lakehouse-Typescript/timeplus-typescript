import { DbError } from "../../common/errors.ts";
import { type Next, Operator } from "../operator.ts";
import type { SortDescription } from "../descriptions.ts";
import type { SortingSettings } from "../steps/sorting.ts";

export class SortingTransform extends Operator {
	readonly name = "MergeSortingTransform";

	constructor(input: Operator, _order: SortDescription, _known: SortDescription, _limit: number, _settings: SortingSettings) {
		super(input.header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}
