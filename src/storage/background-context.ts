import { type Engine, QueryContext, Session } from "../interpreter/context.ts";

/** A context for work that no query asked for. */
export function backgroundContext(engine: Engine): QueryContext {
	return new QueryContext(new Session(engine, "default", { interface: "background" }), { internal: true });
}
