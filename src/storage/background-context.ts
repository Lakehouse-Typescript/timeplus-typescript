import { type Engine, QueryContext, Session } from "../interpreter/context.ts";
import { dropLimits } from "../interpreter/limits.ts";

/** A context for work that no query asked for. It has the settings of the server, but not its limits, which are for queries. */
export function backgroundContext(engine: Engine): QueryContext {
	const session = new Session(engine, "default", { interface: "background" });
	dropLimits(session.settings, { time: true, memory: true });
	return new QueryContext(session, { internal: true });
}

/** A context for a query that runs until somebody stops it, such as that of a view. Limits of the server would stop it again and again. */
export function endlessContext(engine: Engine, queryId: string): QueryContext {
	const session = new Session(engine, "", { interface: "background" });
	dropLimits(session.settings, { time: true });
	return new QueryContext(session, { queryId });
}
