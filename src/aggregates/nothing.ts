import type { Column, ColumnBuilder, Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { type DataType, NullableType, types } from "../types/index.ts";
import { type AggregateFunction, type GroupedStates, ObjectStates } from "./aggregate-function.ts";
import { BoundAggregate, defineAggregate, noParameters, type RowStep } from "./support.ts";

class NothingStates extends ObjectStates<null> {
	override add(): void {}
	override addToOne(): void {}
}

/** Stands for functions whose arguments can only be null: the result is the default value of its type. */
export class NothingFunction extends BoundAggregate<null> {
	readonly resultType: DataType;

	constructor(argumentTypes: readonly DataType[], parameters: readonly Value[]) {
		super("nothing", argumentTypes, parameters);
		this.resultType = argumentTypes[0] ?? new NullableType(types.nothing);
	}

	create(): null {
		return null;
	}
	bind(_: readonly Column[]): RowStep<null> {
		return () => {};
	}
	override bindNegate(_: readonly Column[]): RowStep<null> {
		return () => {};
	}
	merge(): void {}
	result(_: null, output: ColumnBuilder): void {
		output.appendDefault();
	}
	serialize(_: null, output: ByteWriter): void {
		output.u8(0);
	}
	deserialize(input: ByteReader): null {
		input.u8();
		return null;
	}
	override createGroups(): GroupedStates<null> {
		return new NothingStates(this as AggregateFunction<null>);
	}
}

export function registerNothing(): void {
	defineAggregate("nothing", (call) => {
		noParameters(call);
		return new NothingFunction(call.types, []);
	});
}
