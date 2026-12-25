import { DbError } from "../../common/errors.ts";
import { type Next, Operator } from "../operator.ts";
import type { Header } from "../../common/block.ts";
import type { WindowDescription } from "../descriptions.ts";

export class WindowTransform extends Operator {
	readonly name = "WindowTransform";

	constructor(input: Operator, header: Header, _window: WindowDescription) {
		super(header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}
