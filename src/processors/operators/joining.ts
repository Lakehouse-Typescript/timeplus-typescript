import { DbError } from "../../common/errors.ts";
import { type Next, Operator } from "../operator.ts";
import type { Header } from "../../common/block.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { JoinDescription } from "../descriptions.ts";
import type { JoinSide } from "../join/join.ts";
import type { JoinOptions } from "../steps/join.ts";

export class JoinOperator extends Operator {
	readonly name = "JoiningTransform";

	constructor(left: Operator, right: Operator, header: Header, _join: JoinDescription, _options: JoinOptions, _context: QueryContext) {
		super(header, [left, right]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}

export class FilledJoinTransform extends Operator {
	readonly name = "JoiningTransform";

	constructor(input: Operator, header: Header, _right: JoinSide, _join: JoinDescription) {
		super(header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}
