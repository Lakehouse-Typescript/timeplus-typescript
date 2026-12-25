import { DbError } from "../../common/errors.ts";
import type { DropObjectQuery } from "../../parser/ast.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { nothing } from "./common.ts";

type Drop = (query: DropObjectQuery, context: QueryContext) => Promise<void>;

const drops = new Map<DropObjectQuery["object"], Drop>();

/** Says how `DROP` removes things of a kind that have just a name. */
export function registerDrop(object: DropObjectQuery["object"], drop: Drop): void {
	drops.set(object, drop);
}

registerStatement("drop_object", async (query, context) => {
	const drop = drops.get(query.object);
	if (!drop) throw new DbError("NOT_IMPLEMENTED", `DROP ${query.object.replaceAll("_", " ").toUpperCase()} is not supported`);
	await drop(query, context);
	return nothing;
});
