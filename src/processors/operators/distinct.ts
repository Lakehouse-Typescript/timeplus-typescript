import { DbError } from "../../common/errors.ts";
import { type Next, Operator } from "../operator.ts";
import type { SizeLimits } from "../descriptions.ts";

export class DistinctTransform extends Operator {
	readonly name = "DistinctTransform";

	constructor(input: Operator, _columns: readonly string[], _limits: SizeLimits, _limitHint: number) {
		super(input.header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}
