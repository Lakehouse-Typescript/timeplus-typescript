import { DbError } from "../../common/errors.ts";
import { type Next, Operator } from "../operator.ts";
import type { Header } from "../../common/block.ts";
import type { AggregationParams } from "../aggregation-params.ts";
import type { SortDescription } from "../descriptions.ts";
import type { GroupingSet } from "../steps/aggregating.ts";

export class AggregatingTransform extends Operator {
	readonly name = "AggregatingTransform";

	constructor(
		input: Operator,
		header: Header,
		_params: AggregationParams,
		_final: boolean,
		_inputOrder: SortDescription,
		_groupOrder: SortDescription,
	) {
		super(header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}

export class GroupingSetsTransform extends Operator {
	readonly name = "AggregatingTransform";

	constructor(input: Operator, header: Header, _params: AggregationParams, _final: boolean, _sets: readonly GroupingSet[]) {
		super(header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}

export class MergingAggregatedTransform extends Operator {
	readonly name = "MergingAggregatedTransform";

	constructor(input: Operator, header: Header, _params: AggregationParams, _final: boolean) {
		super(header, [input]);
	}

	next(): Next {
		throw new DbError("NOT_IMPLEMENTED", `${this.name} is not implemented yet`);
	}
}
