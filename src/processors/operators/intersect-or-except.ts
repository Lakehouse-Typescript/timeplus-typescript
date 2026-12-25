import { DbError } from "../../common/errors.ts";
import { type Next, Operator } from "../operator.ts";
import type { Header } from "../../common/block.ts";

export type SetOperation = "intersect" | "except";

export class IntersectOrExceptOperator extends Operator {
	readonly name = "IntersectOrExcept";

	constructor(header: Header, inputs: readonly Operator[], _operation: SetOperation) {
		super(header, inputs);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}
