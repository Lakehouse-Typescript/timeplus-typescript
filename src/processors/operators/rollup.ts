import { DbError } from "../../common/errors.ts";
import { type Next, Operator } from "../operator.ts";
import type { Header } from "../../common/block.ts";
import type { AggregationParams } from "../aggregation-params.ts";

export class RollupTransform extends Operator {
	readonly name = "RollupTransform";

	constructor(input: Operator, header: Header, _params: AggregationParams, _final: boolean) {
		super(header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}

export class CubeTransform extends Operator {
	readonly name = "CubeTransform";

	constructor(input: Operator, header: Header, _params: AggregationParams, _final: boolean) {
		super(header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}
