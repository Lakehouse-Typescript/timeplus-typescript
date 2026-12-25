import { DbError } from "../../common/errors.ts";
import { type Next, Operator } from "../operator.ts";

export class LimitByTransform extends Operator {
	readonly name = "LimitByTransform";

	constructor(input: Operator, _length: number, _offset: number, _columns: readonly string[]) {
		super(input.header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}
