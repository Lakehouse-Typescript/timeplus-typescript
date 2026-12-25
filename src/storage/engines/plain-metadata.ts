import { TableDescriber } from "../describe.ts";
import type { TableMetadata } from "../table.ts";
import type { EngineArguments } from "./registry.ts";

/** The definition of a table whose engine has no keys. */
export function plainMetadata({
	columns,
	query,
	storage,
	context,
}: Pick<EngineArguments, "columns" | "query" | "storage" | "context">): TableMetadata {
	const constraints = query.columns?.constraints;
	const describer = constraints?.length ? new TableDescriber(columns, context) : undefined;
	return {
		columns,
		comment: query.comment ?? "",
		settings: storage?.settings ?? [],
		constraints: constraints?.map((constraint) => describer!.constraint(constraint)),
		version: 0,
	};
}
