import { DbError } from "../../common/errors.ts";
import { evaluateSync } from "../../interpreter/constant.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { convertValueOrThrow } from "../../interpreter/convert-value.ts";
import type { Partition } from "../../parser/ast.ts";
import { isTuple } from "../../types/index.ts";
import { checkPartitionId } from "./part-name.ts";
import type { PartStore } from "./part-store.ts";
import { type PartitionValues, partitionId } from "./partition.ts";

const invalid = (message: string): DbError => new DbError("INVALID_PARTITION_VALUE", message);

/** The id of the partition that a statement names, be it by its id or by the values of the key. */
export function partitionIdOf({ value, id = "", all, fieldsCount = 0 }: Partition, store: PartStore, context: QueryContext): string {
	if (all) throw new DbError("SUPPORT_IS_DISABLED", "Only Support DETACH PARTITION ALL currently");
	if (!value) {
		checkPartitionId(id);
		return id;
	}
	if (store.dateColumn && value.kind === "literal" && value.value.type === "string") {
		checkPartitionId(value.value.value);
		return value.value.value;
	}
	const types = store.schema.partitionTypes;
	if (fieldsCount !== types.length) {
		throw invalid(`Wrong number of fields in the partition expression: ${fieldsCount}, must be: ${types.length}`);
	}
	let values: PartitionValues;
	if (types.length === 0) {
		if (value.kind === "function" && value.args.length > 0) throw invalid("Partition key is empty, expected 'tuple()' as partition key");
		values = [];
	} else if (types.length === 1) {
		const isInTuple = value.kind === "function" && value.name === "tuple_cast" && value.args.length === 1;
		const single = evaluateSync(isInTuple ? value.args[0]! : value, context);
		values = [convertValueOrThrow(single.column.get(0), single.type, types[0]!)];
	} else {
		const { type, column } = evaluateSync(value, context);
		if (!isTuple(type)) throw invalid(`Expected tuple for complex partition key, got ${type.name}`);
		const elements = column.get(0) as PartitionValues;
		values = elements.map((element, i) => convertValueOrThrow(element, type.elements[i]!, types[i]!));
	}
	return partitionId(values, types);
}
