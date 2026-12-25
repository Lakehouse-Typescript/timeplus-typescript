import type { CreateQuery } from "../parser/ast.ts";

/** Whether a definition is that of a materialized view. A `SCHEDULED` one is the same, except for the word in its definition. */
export const isMaterializedView = (object: CreateQuery["object"] | undefined): boolean =>
	object === "materialized_view" || object === "scheduled_materialized_view";
